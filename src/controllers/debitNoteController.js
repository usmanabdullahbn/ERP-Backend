const DebitNote = require('../models/DebitNote');
const Bill = require('../models/Bill');
const Product = require('../models/Product');
const Supplier = require('../models/Supplier');
const Warehouse = require('../models/Warehouse');
const StockMovement = require('../models/StockMovement');
const { nextNumber } = require('../services/numberSequence');
const { postJournal, reverseJournal, round2, roundedTotal } = require('../services/ledgerService');
const { recordMovement, rollbackMovements } = require('../services/inventoryService');
const { getAccountByCode, getOrCreateSystemAccount } = require('../utils/getAccount');
const SYS = require('../utils/systemAccounts');
const { withTransaction, httpError } = require('../services/transaction');
const { isAdminRequest } = require('../middleware/rbac');

const POSTED_STATUSES = ['POSTED', 'PARTIALLY_APPLIED', 'APPLIED'];

function lineDiscountAmount(item) {
  const lineBase = round2(item.quantity * item.unitCost);
  return round2((lineBase * (item.discountRate || 0)) / 100);
}

function netLineBase(item) {
  const lineBase = round2(item.quantity * item.unitCost);
  return round2(lineBase - lineDiscountAmount(item));
}

function netUnitCost(item) {
  return item.quantity ? netLineBase(item) / item.quantity : 0;
}

function computeTotals(items) {
  let subTotal = 0;
  let taxTotal = 0;
  const withLineTotal = items.map((it) => {
    const discountRate = Number(it.discountRate || 0);
    const lineBase = round2(it.quantity * it.unitCost);
    const discountAmount = round2((lineBase * discountRate) / 100);
    const taxableBase = round2(lineBase - discountAmount);
    const lineTax = round2((taxableBase * (it.taxRate || 0)) / 100);
    subTotal += taxableBase;
    taxTotal += lineTax;
    return {
      ...it,
      warehouse: it.warehouse || null,
      discountRate,
      lineTotal: round2(taxableBase + lineTax)
    };
  });
  return {
    items: withLineTotal,
    subTotal: round2(subTotal),
    taxTotal: round2(taxTotal),
    ...roundedTotal(round2(subTotal), round2(taxTotal))
  };
}

function syncDebitNoteStatus(dn) {
  const applied = round2((dn.allocations || []).reduce((s, a) => s + Number(a.amount || 0), 0));
  dn.amountApplied = applied;
  if (POSTED_STATUSES.includes(dn.status)) {
    dn.status = applied <= 0 ? 'POSTED' : applied >= dn.grandTotal ? 'APPLIED' : 'PARTIALLY_APPLIED';
  }
}

async function applyAmountToBill(billId, delta) {
  const bill = await Bill.findById(billId);
  if (!bill) return;
  bill.amountPaid = round2(Math.max(0, (bill.amountPaid || 0) + delta));
  if (['POSTED', 'PARTIALLY_PAID', 'PAID'].includes(bill.status)) {
    bill.status =
      bill.amountPaid <= 0
        ? 'POSTED'
        : bill.amountPaid >= bill.grandTotal
          ? 'PAID'
          : 'PARTIALLY_PAID';
  }
  await bill.save();
}

async function reverseAllocations(allocations) {
  for (const alloc of allocations || []) {
    if (alloc.bill && alloc.amount > 0) {
      await applyAmountToBill(alloc.bill, -Number(alloc.amount));
    }
  }
}

async function restoreDeductedStock(dn, userId, note) {
  if (!dn.returnStock) return;
  for (const item of dn.items || []) {
    const product = await Product.findById(item.product);
    if (!product || product.type !== 'STOCK' || !item.warehouse) continue;
    const outbound = await StockMovement.findOne({
      sourceType: 'DEBIT_NOTE',
      sourceId: dn._id,
      product: item.product,
      warehouse: item.warehouse,
      direction: 'OUT'
    }).sort({ createdAt: -1 });

    await recordMovement({
      product: item.product,
      warehouse: item.warehouse,
      direction: 'IN',
      quantity: item.quantity,
      unitCost: outbound ? outbound.unitCost : netUnitCost(item),
      sourceType: 'DEBIT_NOTE_VOID',
      sourceId: dn._id,
      note,
      createdBy: userId
    });
  }
}

async function validateReferences({ supplier, sourceBill, items, returnStock }) {
  const supplierDoc = await Supplier.findById(supplier);
  if (!supplierDoc) throw httpError(400, 'Selected supplier does not exist.');

  if (sourceBill) {
    const bill = await Bill.findById(sourceBill);
    if (!bill) throw httpError(400, 'Linked source bill does not exist.');
    if (String(bill.supplier) !== String(supplierDoc._id)) {
      throw httpError(400, 'Source bill belongs to a different supplier.');
    }
    if (!['POSTED', 'PARTIALLY_PAID', 'PAID'].includes(bill.status)) {
      throw httpError(400, `Cannot link debit note to ${bill.billNumber} because it is ${bill.status.toLowerCase()}.`);
    }
  }

  const productIds = [...new Set(items.map((it) => String(it.product)))];
  const products = await Product.find({ _id: { $in: productIds } });
  if (products.length !== productIds.length) {
    throw httpError(400, 'One or more line items reference a product that does not exist.');
  }
  const productMap = new Map(products.map((p) => [String(p._id), p]));

  const defaultWh = returnStock
    ? (await Warehouse.findOne({ isDefault: true })) || (await Warehouse.findOne())
    : null;

  const normalized = items.map((it) => {
    const prod = productMap.get(String(it.product));
    let wh = it.warehouse || null;
    if (returnStock && prod?.type === 'STOCK' && !wh) {
      wh = defaultWh ? defaultWh._id : null;
    }
    if (returnStock && prod?.type === 'STOCK' && !wh) {
      throw httpError(400, `Warehouse is required to return stock item "${prod.name}".`);
    }
    return {
      ...it,
      warehouse: wh,
      discountRate: Number(it.discountRate || 0)
    };
  });

  const warehouseIds = [...new Set(normalized.map((it) => it.warehouse).filter(Boolean).map(String))];
  if (warehouseIds.length) {
    const warehouses = await Warehouse.find({ _id: { $in: warehouseIds } });
    if (warehouses.length !== warehouseIds.length) {
      throw httpError(400, 'One or more line items reference a warehouse that does not exist.');
    }
  }

  return { supplierDoc, items: normalized, productMap };
}

async function assertSourceBillReturnLimits({ sourceBill, items, grandTotal, returnStock, excludeId = null, productMap = null }) {
  if (!sourceBill) return;
  const bill = await Bill.findById(sourceBill);
  if (!bill) return;

  const priorNotes = await DebitNote.find({
    sourceBill: bill._id,
    status: { $ne: 'VOID' },
    ...(excludeId ? { _id: { $ne: excludeId } } : {})
  });

  const priorTotal = round2(priorNotes.reduce((s, n) => s + Number(n.grandTotal || 0), 0));
  if (round2(priorTotal + grandTotal) > round2(bill.grandTotal)) {
    throw httpError(
      400,
      `Total debit (${round2(priorTotal + grandTotal)}) against ${bill.billNumber} would exceed the bill total (${bill.grandTotal}).`
    );
  }

  if (returnStock) {
    const boughtByProd = {};
    for (const it of bill.items || []) {
      const k = String(it.product);
      boughtByProd[k] = round2((boughtByProd[k] || 0) + Number(it.quantity || 0));
    }

    const returnedByProd = {};
    for (const n of priorNotes) {
      if (!n.returnStock) continue;
      for (const it of n.items || []) {
        const k = String(it.product);
        returnedByProd[k] = round2((returnedByProd[k] || 0) + Number(it.quantity || 0));
      }
    }

    for (const it of items || []) {
      const k = String(it.product);
      const nextQty = round2((returnedByProd[k] || 0) + Number(it.quantity || 0));
      const boughtQty = boughtByProd[k] || 0;
      if (nextQty > boughtQty) {
        const prod = productMap?.get(k) || (await Product.findById(it.product));
        throw httpError(
          400,
          `Returned quantity (${nextQty}) for "${prod?.name || 'item'}" exceeds the quantity on ${bill.billNumber} (${boughtQty}).`
        );
      }
      returnedByProd[k] = nextQty;
    }
  }
}

exports.list = async (req, res, next) => {
  try {
    const { status, supplier, availableOnly, allocatedBill, sourceBill } = req.query;
    const filter = {};
    if (status) filter.status = status;
    if (supplier) filter.supplier = supplier;
    if (sourceBill) filter.sourceBill = sourceBill;
    if (allocatedBill) filter['allocations.bill'] = allocatedBill;
    if (availableOnly === 'true') {
      filter.status = { $in: ['POSTED', 'PARTIALLY_APPLIED'] };
    }

    let list = await DebitNote.find(filter)
      .populate('supplier', 'name code')
      .populate('sourceBill', 'billNumber grandTotal')
      .populate('allocations.bill', 'billNumber grandTotal amountPaid status')
      .sort({ date: -1, createdAt: -1 });

    if (availableOnly === 'true') {
      list = list.filter((dn) => dn.remainingCredit > 0);
    }

    res.json(list);
  } catch (err) {
    next(err);
  }
};

exports.get = async (req, res, next) => {
  try {
    const dn = await DebitNote.findById(req.params.id)
      .populate('supplier')
      .populate('sourceBill', 'billNumber date grandTotal amountPaid status')
      .populate('items.product', 'name sku unit altUnit altUnitFactor type')
      .populate('items.warehouse', 'name code')
      .populate('allocations.bill', 'billNumber date grandTotal amountPaid status')
      .populate('journalEntry');
    if (!dn) return res.status(404).json({ message: 'Debit note not found.' });
    res.json(dn);
  } catch (err) {
    next(err);
  }
};

exports.create = async (req, res, next) => {
  try {
    const { supplier, sourceBill, date, docRef, reason, returnStock = true, items, notes, postNow, autoApply = true } = req.body;
    if (!items || !items.length) return res.status(400).json({ message: 'At least one line item is required.' });
    if (postNow && !isAdminRequest(req)) {
      return res.status(403).json({ message: 'Only admins can post debit notes. Save it as a draft instead.' });
    }

    const dnId = await withTransaction(async () => {
      const { items: normalizedItems, productMap } = await validateReferences({
        supplier,
        sourceBill: sourceBill || null,
        items,
        returnStock: Boolean(returnStock)
      });
      const totals = computeTotals(normalizedItems);
      if (totals.grandTotal <= 0) throw httpError(400, 'Debit note total must be greater than zero.');
      await assertSourceBillReturnLimits({
        sourceBill: sourceBill || null,
        items: totals.items,
        grandTotal: totals.grandTotal,
        returnStock: Boolean(returnStock),
        productMap
      });

      const debitNoteNumber = await nextNumber('debitNote', 'DN');

      const [dn] = await DebitNote.create([
        {
          debitNoteNumber,
          supplier,
          sourceBill: sourceBill || null,
          date: date || new Date(),
          docRef,
          reason,
          returnStock: Boolean(returnStock),
          items: totals.items,
          subTotal: totals.subTotal,
          taxTotal: totals.taxTotal,
          grandTotal: totals.grandTotal,
          roundOff: totals.roundOff,
          status: 'DRAFT',
          notes,
          createdBy: req.user._id
        }
      ]);

      if (postNow) {
        await postDebitNote(dn._id, req.user._id, { autoApply: Boolean(autoApply) });
      }
      return dn._id;
    });

    const populated = await DebitNote.findById(dnId)
      .populate('supplier', 'name code')
      .populate('sourceBill', 'billNumber');
    res.status(201).json(populated);
  } catch (err) {
    next(err);
  }
};

exports.update = async (req, res, next) => {
  try {
    const { supplier, sourceBill, date, docRef, reason, returnStock = true, items, notes, postNow, autoApply = true } = req.body;
    if (!items || !items.length) return res.status(400).json({ message: 'At least one line item is required.' });
    if (postNow && !isAdminRequest(req)) {
      return res.status(403).json({ message: 'Only admins can post debit notes. Save it as a draft instead.' });
    }

    const dnId = await withTransaction(async () => {
      const dn = await DebitNote.findById(req.params.id);
      if (!dn) throw httpError(404, 'Debit note not found.');
      if (!isAdminRequest(req) && dn.status !== 'DRAFT') {
        throw httpError(403, 'Only admins can edit posted or voided debit notes.');
      }
      if (dn.status === 'POSTING') throw httpError(400, 'Debit note is currently being posted. Try again shortly.');

      const { items: normalizedItems, productMap } = await validateReferences({
        supplier,
        sourceBill: sourceBill || null,
        items,
        returnStock: Boolean(returnStock)
      });
      const totals = computeTotals(normalizedItems);
      if (totals.grandTotal <= 0) throw httpError(400, 'Debit note total must be greater than zero.');
      await assertSourceBillReturnLimits({
        sourceBill: sourceBill || null,
        items: totals.items,
        grandTotal: totals.grandTotal,
        returnStock: Boolean(returnStock),
        excludeId: dn._id,
        productMap
      });

      if (POSTED_STATUSES.includes(dn.status)) {
        await reverseAllocations(dn.allocations);
        await restoreDeductedStock(dn, req.user._id, `Admin edit reversal of ${dn.debitNoteNumber}`);
        if (dn.journalEntry) {
          await reverseJournal(dn.journalEntry, { createdBy: req.user._id });
          dn.journalEntry = null;
        }
        dn.allocations = [];
        dn.amountApplied = 0;
        dn.status = 'DRAFT';
      } else if (dn.status === 'VOID') {
        dn.allocations = [];
        dn.amountApplied = 0;
        dn.status = 'DRAFT';
        dn.journalEntry = null;
      }

      dn.supplier = supplier;
      dn.sourceBill = sourceBill || null;
      dn.date = date || dn.date;
      dn.docRef = docRef;
      dn.reason = reason;
      dn.returnStock = Boolean(returnStock);
      dn.items = totals.items;
      dn.subTotal = totals.subTotal;
      dn.taxTotal = totals.taxTotal;
      dn.grandTotal = totals.grandTotal;
      dn.roundOff = totals.roundOff;
      dn.notes = notes;
      await dn.save();

      if (postNow) {
        await postDebitNote(dn._id, req.user._id, { autoApply: Boolean(autoApply) });
      }
      return dn._id;
    });

    const populated = await DebitNote.findById(dnId)
      .populate('supplier', 'name code')
      .populate('sourceBill', 'billNumber');
    res.json(populated);
  } catch (err) {
    next(err);
  }
};

async function postDebitNote(debitNoteId, userId, { autoApply = true } = {}) {
  const dn = await DebitNote.findOneAndUpdate(
    { _id: debitNoteId, status: 'DRAFT' },
    { status: 'POSTING' },
    { new: true }
  );
  if (!dn) {
    const existing = await DebitNote.findById(debitNoteId);
    throw httpError(existing ? 400 : 404, existing ? 'Only draft debit notes can be posted.' : 'Debit note not found.');
  }

  const startedAt = new Date();
  let entry = null;
  try {
    await assertSourceBillReturnLimits({
      sourceBill: dn.sourceBill,
      items: dn.items,
      grandTotal: dn.grandTotal,
      returnStock: dn.returnStock,
      excludeId: dn._id
    });
    const ap = await getAccountByCode(SYS.ACCOUNTS_PAYABLE);
    const inventoryAsset = await getAccountByCode(SYS.INVENTORY_ASSET);
    const inputTax = await getAccountByCode(SYS.INPUT_TAX_RECEIVABLE);
    const purchaseReturnsAcct = await getOrCreateSystemAccount(SYS.PURCHASE_RETURNS, {
      name: 'Purchase Returns & Allowances',
      namePattern: /^purchase returns/i,
      type: 'INCOME',
      subType: 'Purchase Return',
      normalBalance: 'credit'
    });

    const memoLabel = dn.returnStock ? `Purchase return ${dn.debitNoteNumber}` : `Debit note ${dn.debitNoteNumber}`;
    const lines = [
      { account: ap._id, debit: dn.grandTotal, credit: 0, memo: memoLabel }
    ];

    const stockByAccount = {};
    let purchaseReturnValue = 0;
    const stockItemsToDeduct = [];

    for (const item of dn.items) {
      const product = await Product.findById(item.product);
      const base = netLineBase(item);

      if (dn.returnStock && product && product.type === 'STOCK' && item.warehouse) {
        const acctId = String(product.inventoryAccount || inventoryAsset._id);
        stockByAccount[acctId] = round2((stockByAccount[acctId] || 0) + base);
        stockItemsToDeduct.push(item);
      } else {
        purchaseReturnValue = round2(purchaseReturnValue + base);
      }
    }

    for (const [acctId, val] of Object.entries(stockByAccount)) {
      if (val > 0) {
        lines.push({ account: acctId, debit: 0, credit: val, memo: memoLabel });
      }
    }
    if (purchaseReturnValue > 0) {
      lines.push({ account: purchaseReturnsAcct._id, debit: 0, credit: purchaseReturnValue, memo: memoLabel });
    }
    if (dn.taxTotal > 0) {
      lines.push({ account: inputTax._id, debit: 0, credit: dn.taxTotal, memo: `Input tax reversal ${dn.debitNoteNumber}` });
    }
    if (dn.roundOff) {
      const roundOffAcct = await getOrCreateSystemAccount(SYS.ROUND_OFF, {
        name: 'Round Off',
        namePattern: /round/i,
        type: 'EXPENSE',
        subType: 'Operating Expense',
        normalBalance: 'debit'
      });
      lines.push({
        account: roundOffAcct._id,
        debit: dn.roundOff < 0 ? -dn.roundOff : 0,
        credit: dn.roundOff > 0 ? dn.roundOff : 0,
        memo: `Round off ${dn.debitNoteNumber}`
      });
    }

    // Deduct stock first so an insufficient-stock error aborts cleanly
    for (const item of stockItemsToDeduct) {
      await recordMovement({
        product: item.product,
        warehouse: item.warehouse,
        direction: 'OUT',
        quantity: item.quantity,
        unitCost: netUnitCost(item),
        sourceType: 'DEBIT_NOTE',
        sourceId: dn._id,
        date: dn.date,
        note: memoLabel,
        createdBy: userId
      });
    }

    entry = await postJournal({
      date: dn.date,
      sourceType: 'DEBIT_NOTE',
      sourceId: dn._id,
      reference: dn.debitNoteNumber,
      narration: `${dn.returnStock ? 'Purchase return' : 'Debit note'} ${dn.debitNoteNumber}${dn.reason ? ` — ${dn.reason}` : ''}`,
      lines,
      createdBy: userId
    });

    dn.status = 'POSTED';
    dn.journalEntry = entry._id;

    // Auto-offset against sourceBill if it still has an unpaid balance due
    if (autoApply && dn.sourceBill) {
      const srcBill = await Bill.findById(dn.sourceBill);
      if (srcBill && String(srcBill.supplier) === String(dn.supplier) && ['POSTED', 'PARTIALLY_PAID'].includes(srcBill.status)) {
        const billBalance = round2(srcBill.grandTotal - (srcBill.amountPaid || 0));
        const applyAmt = round2(Math.min(dn.grandTotal, Math.max(0, billBalance)));
        if (applyAmt > 0) {
          dn.allocations = [{ bill: srcBill._id, amount: applyAmt, appliedAt: new Date() }];
          await applyAmountToBill(srcBill._id, applyAmt);
        }
      }
    }

    syncDebitNoteStatus(dn);
    await dn.save();
    return dn;
  } catch (err) {
    await rollbackMovements({ sourceType: 'DEBIT_NOTE', sourceId: dn._id, since: startedAt }).catch(() => {});
    if (entry) await reverseJournal(entry._id, { createdBy: userId }).catch(() => {});
    dn.status = 'DRAFT';
    dn.journalEntry = null;
    await dn.save().catch(() => {});
    throw err;
  }
}

exports.post = async (req, res, next) => {
  try {
    const autoApply = req.body?.autoApply !== false;
    const dn = await withTransaction(() => postDebitNote(req.params.id, req.user._id, { autoApply }));
    res.json(dn);
  } catch (err) {
    next(err);
  }
};

exports.allocate = async (req, res, next) => {
  try {
    const { billId, amount } = req.body;
    if (!billId) return res.status(400).json({ message: 'Bill ID is required.' });

    await withTransaction(async () => {
      const dn = await DebitNote.findById(req.params.id);
      if (!dn) throw httpError(404, 'Debit note not found.');
      if (!['POSTED', 'PARTIALLY_APPLIED'].includes(dn.status)) {
        throw httpError(400, 'Only posted debit notes with remaining credit can be applied.');
      }

      const remaining = round2(dn.grandTotal - (dn.amountApplied || 0));
      if (remaining <= 0) throw httpError(400, 'This debit note has no remaining credit to apply.');

      const bill = await Bill.findById(billId);
      if (!bill) throw httpError(404, 'Target bill not found.');
      if (String(bill.supplier) !== String(dn.supplier)) {
        throw httpError(400, 'Debit note can only be applied to a bill of the same supplier.');
      }
      if (!['POSTED', 'PARTIALLY_PAID'].includes(bill.status)) {
        throw httpError(400, `Bill ${bill.billNumber} is ${bill.status.toLowerCase().replace('_', ' ')} and has no open balance.`);
      }

      const billBalance = round2(bill.grandTotal - (bill.amountPaid || 0));
      if (billBalance <= 0) throw httpError(400, `Bill ${bill.billNumber} is already settled.`);

      const applyAmt = amount !== undefined && amount !== null && amount !== ''
        ? round2(Number(amount))
        : round2(Math.min(remaining, billBalance));

      if (!(applyAmt > 0)) throw httpError(400, 'Allocation amount must be greater than zero.');
      if (applyAmt > remaining) {
        throw httpError(400, `Amount (${applyAmt}) exceeds remaining debit credit (${remaining}).`);
      }
      if (applyAmt > billBalance) {
        throw httpError(400, `Amount (${applyAmt}) exceeds bill balance due (${billBalance}).`);
      }

      const existingAlloc = dn.allocations.find((a) => String(a.bill) === String(bill._id));
      if (existingAlloc) {
        existingAlloc.amount = round2(existingAlloc.amount + applyAmt);
        existingAlloc.appliedAt = new Date();
      } else {
        dn.allocations.push({ bill: bill._id, amount: applyAmt, appliedAt: new Date() });
      }

      syncDebitNoteStatus(dn);
      await dn.save();
      await applyAmountToBill(bill._id, applyAmt);
    });

    const populated = await DebitNote.findById(req.params.id)
      .populate('supplier')
      .populate('sourceBill', 'billNumber date grandTotal amountPaid status')
      .populate('items.product', 'name sku unit altUnit altUnitFactor type')
      .populate('items.warehouse', 'name code')
      .populate('allocations.bill', 'billNumber date grandTotal amountPaid status')
      .populate('journalEntry');
    res.json(populated);
  } catch (err) {
    next(err);
  }
};

exports.unallocate = async (req, res, next) => {
  try {
    const { billId } = req.body;
    if (!billId) return res.status(400).json({ message: 'Bill ID is required.' });

    await withTransaction(async () => {
      const dn = await DebitNote.findById(req.params.id);
      if (!dn) throw httpError(404, 'Debit note not found.');
      if (!POSTED_STATUSES.includes(dn.status)) {
        throw httpError(400, 'Cannot modify allocations on an unposted or voided debit note.');
      }

      const idx = dn.allocations.findIndex((a) => String(a.bill) === String(billId));
      if (idx === -1) throw httpError(400, 'No allocation found for that bill.');

      const removedAmount = Number(dn.allocations[idx].amount || 0);
      dn.allocations.splice(idx, 1);

      syncDebitNoteStatus(dn);
      await dn.save();
      if (removedAmount > 0) {
        await applyAmountToBill(billId, -removedAmount);
      }
    });

    const populated = await DebitNote.findById(req.params.id)
      .populate('supplier')
      .populate('sourceBill', 'billNumber date grandTotal amountPaid status')
      .populate('items.product', 'name sku unit altUnit altUnitFactor type')
      .populate('items.warehouse', 'name code')
      .populate('allocations.bill', 'billNumber date grandTotal amountPaid status')
      .populate('journalEntry');
    res.json(populated);
  } catch (err) {
    next(err);
  }
};

exports.void = async (req, res, next) => {
  try {
    const dn = await withTransaction(async () => {
      const dn = await DebitNote.findById(req.params.id);
      if (!dn) throw httpError(404, 'Debit note not found.');
      if (dn.status === 'VOID') throw httpError(400, 'This debit note has already been voided.');
      if (dn.status === 'DRAFT') throw httpError(400, 'Draft debit notes have nothing to void — delete them instead.');
      if (dn.status === 'POSTING') throw httpError(400, 'Debit note is currently being posted. Try again shortly.');

      await reverseAllocations(dn.allocations);
      await restoreDeductedStock(dn, req.user._id, `Void of debit note ${dn.debitNoteNumber}`);

      if (dn.journalEntry) {
        await reverseJournal(dn.journalEntry, { createdBy: req.user._id });
      }

      dn.allocations = [];
      dn.amountApplied = 0;
      dn.status = 'VOID';
      await dn.save();
      return dn;
    });
    res.json(dn);
  } catch (err) {
    next(err);
  }
};

exports.remove = async (req, res, next) => {
  try {
    await withTransaction(async () => {
      const dn = await DebitNote.findById(req.params.id);
      if (!dn) throw httpError(404, 'Debit note not found.');
      if (dn.status === 'POSTING') throw httpError(400, 'Debit note is currently being posted. Try again shortly.');

      if (POSTED_STATUSES.includes(dn.status)) {
        await reverseAllocations(dn.allocations);
        await restoreDeductedStock(dn, req.user._id, `Admin deletion of debit note ${dn.debitNoteNumber}`);
        if (dn.journalEntry) {
          await reverseJournal(dn.journalEntry, { createdBy: req.user._id });
        }
      }

      await dn.deleteOne();
    });
    res.json({ message: 'Debit note deleted.' });
  } catch (err) {
    next(err);
  }
};

exports.postDebitNote = postDebitNote;
