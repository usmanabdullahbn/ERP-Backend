const CreditNote = require('../models/CreditNote');
const Invoice = require('../models/Invoice');
const Product = require('../models/Product');
const Customer = require('../models/Customer');
const Warehouse = require('../models/Warehouse');
const Account = require('../models/Account');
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
  const lineBase = round2(item.quantity * item.unitPrice);
  return round2((lineBase * (item.discountRate || 0)) / 100);
}

function computeTotals(items) {
  let subTotal = 0;
  let taxTotal = 0;
  const withLineTotal = items.map((it) => {
    const discountRate = Number(it.discountRate ?? 0);
    const lineBase = round2(it.quantity * it.unitPrice);
    const discountAmount = lineDiscountAmount({ ...it, discountRate });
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

function syncCreditNoteStatus(cn) {
  const applied = round2((cn.allocations || []).reduce((s, a) => s + Number(a.amount || 0), 0));
  cn.amountApplied = applied;
  if (POSTED_STATUSES.includes(cn.status)) {
    cn.status = applied <= 0 ? 'POSTED' : applied >= cn.grandTotal ? 'APPLIED' : 'PARTIALLY_APPLIED';
  }
}

async function applyAmountToInvoice(invoiceId, delta) {
  const invoice = await Invoice.findById(invoiceId);
  if (!invoice) return;
  invoice.amountPaid = round2(Math.max(0, (invoice.amountPaid || 0) + delta));
  if (['POSTED', 'PARTIALLY_PAID', 'PAID'].includes(invoice.status)) {
    invoice.status =
      invoice.amountPaid <= 0
        ? 'POSTED'
        : invoice.amountPaid >= invoice.grandTotal
          ? 'PAID'
          : 'PARTIALLY_PAID';
  }
  await invoice.save();
}

async function reverseAllocations(allocations) {
  for (const alloc of allocations || []) {
    if (alloc.invoice && alloc.amount > 0) {
      await applyAmountToInvoice(alloc.invoice, -Number(alloc.amount));
    }
  }
}

async function removeReturnedStock(cn, userId, note) {
  if (!cn.returnStock) return;
  for (const item of cn.items || []) {
    const product = await Product.findById(item.product);
    if (!product || product.type !== 'STOCK' || !item.warehouse) continue;
    const inbound = await StockMovement.findOne({
      sourceType: 'CREDIT_NOTE',
      sourceId: cn._id,
      product: item.product,
      warehouse: item.warehouse,
      direction: 'IN'
    }).sort({ createdAt: -1 });

    await recordMovement({
      product: item.product,
      warehouse: item.warehouse,
      direction: 'OUT',
      quantity: item.quantity,
      unitCost: inbound ? inbound.unitCost : product.costPrice,
      sourceType: 'CREDIT_NOTE_VOID',
      sourceId: cn._id,
      note,
      createdBy: userId
    });
  }
}

async function validateReferences({ customer, sourceInvoice, items, returnStock }) {
  const customerDoc = await Customer.findById(customer);
  if (!customerDoc) throw httpError(400, 'Selected customer does not exist.');

  if (sourceInvoice) {
    const inv = await Invoice.findById(sourceInvoice);
    if (!inv) throw httpError(400, 'Linked source invoice does not exist.');
    if (String(inv.customer) !== String(customerDoc._id)) {
      throw httpError(400, 'Source invoice belongs to a different customer.');
    }
    if (!['POSTED', 'PARTIALLY_PAID', 'PAID'].includes(inv.status)) {
      throw httpError(400, `Cannot link credit note to ${inv.invoiceNumber} because it is ${inv.status.toLowerCase()}.`);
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
      discountRate:
        it.discountRate === undefined || it.discountRate === null
          ? Number(customerDoc.discountRate || 0)
          : Number(it.discountRate)
    };
  });

  const warehouseIds = [...new Set(normalized.map((it) => it.warehouse).filter(Boolean).map(String))];
  if (warehouseIds.length) {
    const warehouses = await Warehouse.find({ _id: { $in: warehouseIds } });
    if (warehouses.length !== warehouseIds.length) {
      throw httpError(400, 'One or more line items reference a warehouse that does not exist.');
    }
  }

  return { customerDoc, items: normalized, productMap };
}

/*
  Prevents over-crediting or over-returning items against a linked source invoice:
  1. Cumulative non-voided credit notes on the invoice cannot exceed invoice.grandTotal.
  2. When returnStock is true, cumulative returned quantity per product cannot exceed sold quantity on the invoice.
*/
async function assertSourceInvoiceReturnLimits({ sourceInvoice, items, grandTotal, returnStock, excludeId = null, productMap = null }) {
  if (!sourceInvoice) return;
  const inv = await Invoice.findById(sourceInvoice);
  if (!inv) return;

  const priorNotes = await CreditNote.find({
    sourceInvoice: inv._id,
    status: { $ne: 'VOID' },
    ...(excludeId ? { _id: { $ne: excludeId } } : {})
  });

  const priorTotal = round2(priorNotes.reduce((s, n) => s + Number(n.grandTotal || 0), 0));
  if (round2(priorTotal + grandTotal) > round2(inv.grandTotal)) {
    throw httpError(
      400,
      `Total credit (${round2(priorTotal + grandTotal)}) against ${inv.invoiceNumber} would exceed the invoice total (${inv.grandTotal}).`
    );
  }

  if (returnStock) {
    const soldByProd = {};
    for (const it of inv.items || []) {
      const k = String(it.product);
      soldByProd[k] = round2((soldByProd[k] || 0) + Number(it.quantity || 0));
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
      const soldQty = soldByProd[k] || 0;
      if (nextQty > soldQty) {
        const prod = productMap?.get(k) || (await Product.findById(it.product));
        throw httpError(
          400,
          `Returned quantity (${nextQty}) for "${prod?.name || 'item'}" exceeds the quantity sold on ${inv.invoiceNumber} (${soldQty}).`
        );
      }
      returnedByProd[k] = nextQty;
    }
  }
}

exports.list = async (req, res, next) => {
  try {
    const { status, customer, availableOnly, allocatedInvoice, sourceInvoice } = req.query;
    const filter = {};
    if (status) filter.status = status;
    if (customer) filter.customer = customer;
    if (sourceInvoice) filter.sourceInvoice = sourceInvoice;
    if (allocatedInvoice) filter['allocations.invoice'] = allocatedInvoice;
    if (availableOnly === 'true') {
      filter.status = { $in: ['POSTED', 'PARTIALLY_APPLIED'] };
    }

    let list = await CreditNote.find(filter)
      .populate('customer', 'name code')
      .populate('sourceInvoice', 'invoiceNumber grandTotal')
      .populate('allocations.invoice', 'invoiceNumber grandTotal amountPaid status')
      .sort({ date: -1, createdAt: -1 });

    if (availableOnly === 'true') {
      list = list.filter((cn) => cn.remainingCredit > 0);
    }

    res.json(list);
  } catch (err) {
    next(err);
  }
};

exports.get = async (req, res, next) => {
  try {
    const cn = await CreditNote.findById(req.params.id)
      .populate('customer')
      .populate('sourceInvoice', 'invoiceNumber date grandTotal amountPaid status')
      .populate('items.product', 'name sku unit altUnit altUnitFactor type')
      .populate('items.warehouse', 'name code')
      .populate('allocations.invoice', 'invoiceNumber date grandTotal amountPaid status')
      .populate('journalEntry');
    if (!cn) return res.status(404).json({ message: 'Credit note not found.' });
    res.json(cn);
  } catch (err) {
    next(err);
  }
};

exports.create = async (req, res, next) => {
  try {
    const { customer, sourceInvoice, date, docRef, reason, returnStock = true, items, notes, postNow, autoApply = true } = req.body;
    if (!items || !items.length) return res.status(400).json({ message: 'At least one line item is required.' });
    if (postNow && !isAdminRequest(req)) {
      return res.status(403).json({ message: 'Only admins can post credit notes. Save it as a draft instead.' });
    }

    const cnId = await withTransaction(async () => {
      const { items: normalizedItems, productMap } = await validateReferences({
        customer,
        sourceInvoice: sourceInvoice || null,
        items,
        returnStock: Boolean(returnStock)
      });
      const totals = computeTotals(normalizedItems);
      if (totals.grandTotal <= 0) throw httpError(400, 'Credit note total must be greater than zero.');
      await assertSourceInvoiceReturnLimits({
        sourceInvoice: sourceInvoice || null,
        items: totals.items,
        grandTotal: totals.grandTotal,
        returnStock: Boolean(returnStock),
        productMap
      });

      const creditNoteNumber = await nextNumber('creditNote', 'CN');

      const [cn] = await CreditNote.create([
        {
          creditNoteNumber,
          customer,
          sourceInvoice: sourceInvoice || null,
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
        await postCreditNote(cn._id, req.user._id, { autoApply: Boolean(autoApply) });
      }
      return cn._id;
    });

    const populated = await CreditNote.findById(cnId)
      .populate('customer', 'name code')
      .populate('sourceInvoice', 'invoiceNumber');
    res.status(201).json(populated);
  } catch (err) {
    next(err);
  }
};

exports.update = async (req, res, next) => {
  try {
    const { customer, sourceInvoice, date, docRef, reason, returnStock = true, items, notes, postNow, autoApply = true } = req.body;
    if (!items || !items.length) return res.status(400).json({ message: 'At least one line item is required.' });
    if (postNow && !isAdminRequest(req)) {
      return res.status(403).json({ message: 'Only admins can post credit notes. Save it as a draft instead.' });
    }

    const cnId = await withTransaction(async () => {
      const cn = await CreditNote.findById(req.params.id);
      if (!cn) throw httpError(404, 'Credit note not found.');
      if (!isAdminRequest(req) && cn.status !== 'DRAFT') {
        throw httpError(403, 'Only admins can edit posted or voided credit notes.');
      }
      if (cn.status === 'POSTING') throw httpError(400, 'Credit note is currently being posted. Try again shortly.');

      const { items: normalizedItems, productMap } = await validateReferences({
        customer,
        sourceInvoice: sourceInvoice || null,
        items,
        returnStock: Boolean(returnStock)
      });
      const totals = computeTotals(normalizedItems);
      if (totals.grandTotal <= 0) throw httpError(400, 'Credit note total must be greater than zero.');
      await assertSourceInvoiceReturnLimits({
        sourceInvoice: sourceInvoice || null,
        items: totals.items,
        grandTotal: totals.grandTotal,
        returnStock: Boolean(returnStock),
        excludeId: cn._id,
        productMap
      });

      if (POSTED_STATUSES.includes(cn.status)) {
        await reverseAllocations(cn.allocations);
        await removeReturnedStock(cn, req.user._id, `Admin edit reversal of ${cn.creditNoteNumber}`);
        if (cn.journalEntry) {
          await reverseJournal(cn.journalEntry, { createdBy: req.user._id });
          cn.journalEntry = null;
        }
        cn.allocations = [];
        cn.amountApplied = 0;
        cn.status = 'DRAFT';
      } else if (cn.status === 'VOID') {
        cn.allocations = [];
        cn.amountApplied = 0;
        cn.status = 'DRAFT';
        cn.journalEntry = null;
      }

      cn.customer = customer;
      cn.sourceInvoice = sourceInvoice || null;
      cn.date = date || cn.date;
      cn.docRef = docRef;
      cn.reason = reason;
      cn.returnStock = Boolean(returnStock);
      cn.items = totals.items;
      cn.subTotal = totals.subTotal;
      cn.taxTotal = totals.taxTotal;
      cn.grandTotal = totals.grandTotal;
      cn.roundOff = totals.roundOff;
      cn.notes = notes;
      await cn.save();

      if (postNow) {
        await postCreditNote(cn._id, req.user._id, { autoApply: Boolean(autoApply) });
      }
      return cn._id;
    });

    const populated = await CreditNote.findById(cnId)
      .populate('customer', 'name code')
      .populate('sourceInvoice', 'invoiceNumber');
    res.json(populated);
  } catch (err) {
    next(err);
  }
};

async function postCreditNote(creditNoteId, userId, { autoApply = true } = {}) {
  const cn = await CreditNote.findOneAndUpdate(
    { _id: creditNoteId, status: 'DRAFT' },
    { status: 'POSTING' },
    { new: true }
  );
  if (!cn) {
    const existing = await CreditNote.findById(creditNoteId);
    throw httpError(existing ? 400 : 404, existing ? 'Only draft credit notes can be posted.' : 'Credit note not found.');
  }

  const startedAt = new Date();
  let entry = null;
  try {
    await assertSourceInvoiceReturnLimits({
      sourceInvoice: cn.sourceInvoice,
      items: cn.items,
      grandTotal: cn.grandTotal,
      returnStock: cn.returnStock,
      excludeId: cn._id
    });
    const ar = await getAccountByCode(SYS.ACCOUNTS_RECEIVABLE);
    const customerDoc = await Customer.findById(cn.customer);
    const arAccountId = customerDoc?.receivableAccount || ar._id;

    const salesReturnsAcct = await getOrCreateSystemAccount(SYS.SALES_RETURNS, {
      name: 'Sales Returns & Allowances',
      namePattern: /^sales returns/i,
      type: 'EXPENSE',
      subType: 'Sales Return',
      normalBalance: 'debit'
    });
    const salesTaxPayable = await getAccountByCode(SYS.SALES_TAX_PAYABLE);
    const inventoryAsset = await getAccountByCode(SYS.INVENTORY_ASSET);
    const cogs = await getAccountByCode(SYS.COST_OF_GOODS_SOLD);

    const productCache = new Map();
    const salesAccountCache = new Map();
    for (const item of cn.items) {
      const pid = String(item.product);
      if (!productCache.has(pid)) {
        const prod = await Product.findById(item.product);
        productCache.set(pid, prod);
        if (prod?.salesAccount && !salesAccountCache.has(String(prod.salesAccount))) {
          salesAccountCache.set(String(prod.salesAccount), await Account.findById(prod.salesAccount));
        }
      }
    }

    const returnByAccount = {};
    for (const item of cn.items) {
      const prod = productCache.get(String(item.product));
      const customSalesAcct = prod?.salesAccount ? salesAccountCache.get(String(prod.salesAccount)) : null;
      // Trading (non-uPVC) products reverse their own Trading Income account; core products post to 4050 Sales Returns & Allowances
      const targetAcctId =
        customSalesAcct && customSalesAcct.subType === 'Trading Income'
          ? String(customSalesAcct._id)
          : String(salesReturnsAcct._id);
      const netLine = round2(round2((item.quantity || 0) * (item.unitPrice || 0)) - lineDiscountAmount(item));
      returnByAccount[targetAcctId] = round2((returnByAccount[targetAcctId] || 0) + netLine);
    }

    const memoLabel = cn.returnStock ? `Sales return ${cn.creditNoteNumber}` : `Credit note ${cn.creditNoteNumber}`;
    const lines = [];

    for (const [acctId, amt] of Object.entries(returnByAccount)) {
      if (amt > 0) {
        lines.push({ account: acctId, debit: amt, credit: 0, memo: memoLabel });
      }
    }
    if (Object.keys(returnByAccount).length === 0 && cn.subTotal > 0) {
      lines.push({ account: salesReturnsAcct._id, debit: cn.subTotal, credit: 0, memo: memoLabel });
    }

    if (cn.taxTotal > 0) {
      lines.push({
        account: salesTaxPayable._id,
        debit: cn.taxTotal,
        credit: 0,
        memo: `Tax reversal ${cn.creditNoteNumber}`
      });
    }

    if (cn.roundOff) {
      const roundOffAcct = await getOrCreateSystemAccount(SYS.ROUND_OFF, {
        name: 'Round Off',
        namePattern: /round/i,
        type: 'EXPENSE',
        subType: 'Operating Expense',
        normalBalance: 'debit'
      });
      lines.push({
        account: roundOffAcct._id,
        debit: cn.roundOff > 0 ? cn.roundOff : 0,
        credit: cn.roundOff < 0 ? -cn.roundOff : 0,
        memo: `Round off ${cn.creditNoteNumber}`
      });
    }

    lines.push({
      account: arAccountId,
      debit: 0,
      credit: cn.grandTotal,
      memo: memoLabel
    });

    // Return stock into warehouse & reverse COGS when returnStock is enabled
    if (cn.returnStock) {
      const invByAccount = {};
      const cogsByAccount = {};

      for (const item of cn.items) {
        const product = productCache.get(String(item.product));
        if (product && product.type === 'STOCK' && item.warehouse) {
          let unitCost = null;
          if (cn.sourceInvoice) {
            const origMove = await StockMovement.findOne({
              sourceType: 'INVOICE',
              sourceId: cn.sourceInvoice,
              product: item.product,
              direction: 'OUT'
            }).sort({ createdAt: -1 });
            if (origMove && origMove.unitCost > 0) unitCost = origMove.unitCost;
          }
          if (!unitCost) unitCost = product.costPrice;
          if (!unitCost) {
            const lastIn = await StockMovement.findOne({
              product: item.product,
              direction: 'IN',
              unitCost: { $gt: 0 }
            }).sort({ date: -1 });
            if (lastIn) unitCost = lastIn.unitCost;
          }

          const cost = round2((unitCost || 0) * item.quantity);
          if (cost > 0) {
            const invAcctId = String(product.inventoryAccount || inventoryAsset._id);
            const cogsAcctId = String(product.cogsAccount || cogs._id);
            invByAccount[invAcctId] = round2((invByAccount[invAcctId] || 0) + cost);
            cogsByAccount[cogsAcctId] = round2((cogsByAccount[cogsAcctId] || 0) + cost);
          }

          await recordMovement({
            product: item.product,
            warehouse: item.warehouse,
            direction: 'IN',
            quantity: item.quantity,
            unitCost: unitCost || 0,
            sourceType: 'CREDIT_NOTE',
            sourceId: cn._id,
            date: cn.date,
            note: memoLabel,
            createdBy: userId
          });
        }
      }

      for (const [invAcctId, amt] of Object.entries(invByAccount)) {
        if (amt > 0) lines.push({ account: invAcctId, debit: amt, credit: 0, memo: `Stock return ${cn.creditNoteNumber}` });
      }
      for (const [cogsAcctId, amt] of Object.entries(cogsByAccount)) {
        if (amt > 0) lines.push({ account: cogsAcctId, debit: 0, credit: amt, memo: `COGS reversal ${cn.creditNoteNumber}` });
      }
    }

    entry = await postJournal({
      date: cn.date,
      sourceType: 'CREDIT_NOTE',
      sourceId: cn._id,
      reference: cn.creditNoteNumber,
      narration: `${cn.returnStock ? 'Sales return' : 'Credit note'} ${cn.creditNoteNumber}${cn.reason ? ` — ${cn.reason}` : ''}`,
      lines,
      createdBy: userId
    });

    cn.status = 'POSTED';
    cn.journalEntry = entry._id;

    // Auto-offset against sourceInvoice if it still has an unpaid balance due
    if (autoApply && cn.sourceInvoice) {
      const srcInv = await Invoice.findById(cn.sourceInvoice);
      if (srcInv && String(srcInv.customer) === String(cn.customer) && ['POSTED', 'PARTIALLY_PAID'].includes(srcInv.status)) {
        const invBalance = round2(srcInv.grandTotal - (srcInv.amountPaid || 0));
        const applyAmt = round2(Math.min(cn.grandTotal, Math.max(0, invBalance)));
        if (applyAmt > 0) {
          cn.allocations = [{ invoice: srcInv._id, amount: applyAmt, appliedAt: new Date() }];
          await applyAmountToInvoice(srcInv._id, applyAmt);
        }
      }
    }

    syncCreditNoteStatus(cn);
    await cn.save();
    return cn;
  } catch (err) {
    await rollbackMovements({ sourceType: 'CREDIT_NOTE', sourceId: cn._id, since: startedAt }).catch(() => {});
    if (entry) await reverseJournal(entry._id, { createdBy: userId }).catch(() => {});
    cn.status = 'DRAFT';
    cn.journalEntry = null;
    await cn.save().catch(() => {});
    throw err;
  }
}

exports.post = async (req, res, next) => {
  try {
    const autoApply = req.body?.autoApply !== false;
    const cn = await withTransaction(() => postCreditNote(req.params.id, req.user._id, { autoApply }));
    res.json(cn);
  } catch (err) {
    next(err);
  }
};

/*
  Odoo-style credit application: applies open remaining credit from a posted
  Credit Note onto any open posted Invoice of the same customer. No new GL
  entry is needed because posting the Credit Note already credited AR.
*/
exports.allocate = async (req, res, next) => {
  try {
    const { invoiceId, amount } = req.body;
    if (!invoiceId) return res.status(400).json({ message: 'Invoice ID is required.' });

    await withTransaction(async () => {
      const cn = await CreditNote.findById(req.params.id);
      if (!cn) throw httpError(404, 'Credit note not found.');
      if (!['POSTED', 'PARTIALLY_APPLIED'].includes(cn.status)) {
        throw httpError(400, 'Only posted credit notes with remaining credit can be applied.');
      }

      const remaining = round2(cn.grandTotal - (cn.amountApplied || 0));
      if (remaining <= 0) throw httpError(400, 'This credit note has no remaining credit to apply.');

      const invoice = await Invoice.findById(invoiceId);
      if (!invoice) throw httpError(404, 'Target invoice not found.');
      if (String(invoice.customer) !== String(cn.customer)) {
        throw httpError(400, 'Credit note can only be applied to an invoice of the same customer.');
      }
      if (!['POSTED', 'PARTIALLY_PAID'].includes(invoice.status)) {
        throw httpError(400, `Invoice ${invoice.invoiceNumber} is ${invoice.status.toLowerCase().replace('_', ' ')} and has no open balance.`);
      }

      const invBalance = round2(invoice.grandTotal - (invoice.amountPaid || 0));
      if (invBalance <= 0) throw httpError(400, `Invoice ${invoice.invoiceNumber} is already settled.`);

      const applyAmt = amount !== undefined && amount !== null && amount !== ''
        ? round2(Number(amount))
        : round2(Math.min(remaining, invBalance));

      if (!(applyAmt > 0)) throw httpError(400, 'Allocation amount must be greater than zero.');
      if (applyAmt > remaining) {
        throw httpError(400, `Amount (${applyAmt}) exceeds remaining credit (${remaining}).`);
      }
      if (applyAmt > invBalance) {
        throw httpError(400, `Amount (${applyAmt}) exceeds invoice balance due (${invBalance}).`);
      }

      const existingAlloc = cn.allocations.find((a) => String(a.invoice) === String(invoice._id));
      if (existingAlloc) {
        existingAlloc.amount = round2(existingAlloc.amount + applyAmt);
        existingAlloc.appliedAt = new Date();
      } else {
        cn.allocations.push({ invoice: invoice._id, amount: applyAmt, appliedAt: new Date() });
      }

      syncCreditNoteStatus(cn);
      await cn.save();
      await applyAmountToInvoice(invoice._id, applyAmt);
    });

    const populated = await CreditNote.findById(req.params.id)
      .populate('customer')
      .populate('sourceInvoice', 'invoiceNumber date grandTotal amountPaid status')
      .populate('items.product', 'name sku unit altUnit altUnitFactor type')
      .populate('items.warehouse', 'name code')
      .populate('allocations.invoice', 'invoiceNumber date grandTotal amountPaid status')
      .populate('journalEntry');
    res.json(populated);
  } catch (err) {
    next(err);
  }
};

exports.unallocate = async (req, res, next) => {
  try {
    const { invoiceId } = req.body;
    if (!invoiceId) return res.status(400).json({ message: 'Invoice ID is required.' });

    await withTransaction(async () => {
      const cn = await CreditNote.findById(req.params.id);
      if (!cn) throw httpError(404, 'Credit note not found.');
      if (!POSTED_STATUSES.includes(cn.status)) {
        throw httpError(400, 'Cannot modify allocations on an unposted or voided credit note.');
      }

      const idx = cn.allocations.findIndex((a) => String(a.invoice) === String(invoiceId));
      if (idx === -1) throw httpError(400, 'No allocation found for that invoice.');

      const removedAmount = Number(cn.allocations[idx].amount || 0);
      cn.allocations.splice(idx, 1);

      syncCreditNoteStatus(cn);
      await cn.save();
      if (removedAmount > 0) {
        await applyAmountToInvoice(invoiceId, -removedAmount);
      }
    });

    const populated = await CreditNote.findById(req.params.id)
      .populate('customer')
      .populate('sourceInvoice', 'invoiceNumber date grandTotal amountPaid status')
      .populate('items.product', 'name sku unit altUnit altUnitFactor type')
      .populate('items.warehouse', 'name code')
      .populate('allocations.invoice', 'invoiceNumber date grandTotal amountPaid status')
      .populate('journalEntry');
    res.json(populated);
  } catch (err) {
    next(err);
  }
};

exports.void = async (req, res, next) => {
  try {
    const cn = await withTransaction(async () => {
      const cn = await CreditNote.findById(req.params.id);
      if (!cn) throw httpError(404, 'Credit note not found.');
      if (cn.status === 'VOID') throw httpError(400, 'This credit note has already been voided.');
      if (cn.status === 'DRAFT') throw httpError(400, 'Draft credit notes have nothing to void — delete them instead.');
      if (cn.status === 'POSTING') throw httpError(400, 'Credit note is currently being posted. Try again shortly.');

      await reverseAllocations(cn.allocations);
      await removeReturnedStock(cn, req.user._id, `Void of credit note ${cn.creditNoteNumber}`);

      if (cn.journalEntry) {
        await reverseJournal(cn.journalEntry, { createdBy: req.user._id });
      }

      cn.allocations = [];
      cn.amountApplied = 0;
      cn.status = 'VOID';
      await cn.save();
      return cn;
    });
    res.json(cn);
  } catch (err) {
    next(err);
  }
};

exports.remove = async (req, res, next) => {
  try {
    await withTransaction(async () => {
      const cn = await CreditNote.findById(req.params.id);
      if (!cn) throw httpError(404, 'Credit note not found.');
      if (cn.status === 'POSTING') throw httpError(400, 'Credit note is currently being posted. Try again shortly.');

      if (POSTED_STATUSES.includes(cn.status)) {
        await reverseAllocations(cn.allocations);
        await removeReturnedStock(cn, req.user._id, `Admin deletion of credit note ${cn.creditNoteNumber}`);
        if (cn.journalEntry) {
          await reverseJournal(cn.journalEntry, { createdBy: req.user._id });
        }
      }

      await cn.deleteOne();
    });
    res.json({ message: 'Credit note deleted.' });
  } catch (err) {
    next(err);
  }
};

exports.postCreditNote = postCreditNote;
