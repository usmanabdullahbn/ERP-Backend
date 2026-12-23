const Invoice = require('../models/Invoice');
const Product = require('../models/Product');
const Customer = require('../models/Customer');
const Warehouse = require('../models/Warehouse');
const { nextNumber } = require('../services/numberSequence');
const { postJournal, reverseJournal, round2, roundedTotal } = require('../services/ledgerService');
const { recordMovement, rollbackMovements } = require('../services/inventoryService');
const StockMovement = require('../models/StockMovement');
const { getAccountByCode, getOrCreateSystemAccount } = require('../utils/getAccount');
const SYS = require('../utils/systemAccounts');
const Receipt = require('../models/Receipt');
const CreditNote = require('../models/CreditNote');
const Order = require('../models/Order');
const { withTransaction, httpError } = require('../services/transaction');
const { isAdminRequest } = require('../middleware/rbac');

// Statuses whose stock and journal are live and must be reversed on edit/delete.
const POSTED_STATUSES = ['POSTED', 'PARTIALLY_PAID', 'PAID'];

/*
  Puts back the stock a posted invoice sold, at the cost it went out at
  (from the invoice's own stock movement), so the stock value returned
  matches the COGS that the journal reversal takes back out.
*/
async function returnInvoiceStock(invoice, userId, note) {
  for (const item of invoice.items) {
    const product = await Product.findById(item.product);
    if (!product || product.type !== 'STOCK') continue;
    const sale = await StockMovement.findOne({
      sourceType: 'INVOICE', sourceId: invoice._id, product: item.product, warehouse: item.warehouse, direction: 'OUT'
    }).sort({ createdAt: -1 });
    await recordMovement({
      product: item.product,
      warehouse: item.warehouse,
      direction: 'IN',
      quantity: item.quantity,
      unitCost: sale ? sale.unitCost : product.costPrice,
      sourceType: 'INVOICE_VOID',
      sourceId: invoice._id,
      note,
      createdBy: userId
    });
  }
}

function lineDiscountAmount(item) {
  const lineBase = round2(item.quantity * item.unitPrice);
  return round2((lineBase * (item.discountRate || 0)) / 100);
}

/*
  Checks whether any STOCK line items exceed available quantity in their
  selected warehouse. Returns warning strings (using the same wording as
  recordMovement) without blocking a draft save.
*/
async function checkDraftStockWarnings(items) {
  const requestedByKey = new Map();
  const productIds = new Set();
  for (const item of items) {
    const pid = item.product.toString();
    const wid = item.warehouse.toString();
    const key = `${pid}:${wid}`;
    productIds.add(pid);
    requestedByKey.set(key, {
      productId: pid,
      warehouseId: wid,
      quantity: (requestedByKey.get(key)?.quantity || 0) + Number(item.quantity || 0)
    });
  }

  const products = await Product.find({ _id: { $in: [...productIds] }, type: 'STOCK' }).select('name stockByWarehouse');
  const productMap = new Map(products.map((p) => [p._id.toString(), p]));
  const warnings = [];

  for (const { productId, warehouseId, quantity } of requestedByKey.values()) {
    const product = productMap.get(productId);
    if (!product) continue;
    const entry = (product.stockByWarehouse || []).find((s) => s.warehouse.toString() === warehouseId);
    const available = entry ? entry.quantity : 0;
    if (available < quantity) {
      warnings.push(
        `Insufficient stock: only ${available} unit(s) of "${product.name}" available in the selected warehouse (${quantity} requested).`
      );
    }
  }
  return warnings;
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
    return { ...it, discountRate, lineTotal: round2(taxableBase + lineTax) };
  });
  return { items: withLineTotal, subTotal: round2(subTotal), taxTotal: round2(taxTotal), ...roundedTotal(round2(subTotal), round2(taxTotal)) };
}

/* Rejects an invoice payload that references a customer/product/warehouse that doesn't exist. */
async function validateReferences({ customer, items }) {
  const customerDoc = await Customer.findById(customer);
  if (!customerDoc) {
    const err = new Error('Selected customer does not exist.');
    err.statusCode = 400;
    throw err;
  }

  const productIds = [...new Set(items.map((it) => String(it.product)))];
  const warehouseIds = [...new Set(items.map((it) => String(it.warehouse)))];

  // Sequential, not Promise.all: this also runs inside transactions.
  const products = await Product.find({ _id: { $in: productIds } });
  const warehouses = await Warehouse.find({ _id: { $in: warehouseIds } });

  if (products.length !== productIds.length) {
    const err = new Error('One or more line items reference a product that does not exist.');
    err.statusCode = 400;
    throw err;
  }
  if (warehouses.length !== warehouseIds.length) {
    const err = new Error('One or more line items reference a warehouse that does not exist.');
    err.statusCode = 400;
    throw err;
  }

  const defaultDiscount = Number(customerDoc.discountRate || 0);
  const normalizedItems = items.map((it) => ({
    ...it,
    discountRate: it.discountRate === undefined || it.discountRate === null ? defaultDiscount : Number(it.discountRate)
  }));

  return { customerDoc, items: normalizedItems };
}

exports.list = async (req, res, next) => {
  try {
    const { status, customer } = req.query;
    const filter = {};
    if (status) filter.status = status;
    if (customer) filter.customer = customer;
    const invoices = await Invoice.find(filter).populate('customer', 'name code').sort({ date: -1 });
    res.json(invoices);
  } catch (err) {
    next(err);
  }
};

exports.get = async (req, res, next) => {
  try {
    const invoice = await Invoice.findById(req.params.id)
      .populate('customer')
      .populate('items.product', 'name sku unit altUnit altUnitFactor')
      .populate('items.warehouse', 'name code')
      .populate('journalEntry');
    if (!invoice) return res.status(404).json({ message: 'Invoice not found.' });
    res.json(invoice);
  } catch (err) {
    next(err);
  }
};

exports.create = async (req, res, next) => {
  try {
    const { customer, date, dueDate, docRef, paymentTerms, items, notes, postNow } = req.body;
    if (!items || !items.length) return res.status(400).json({ message: 'At least one line item is required.' });
    // Non-admins with sales.manage may only save drafts.
    if (postNow && !isAdminRequest(req)) return res.status(403).json({ message: 'Only admins can post invoices. Save it as a draft instead.' });

    const invoiceId = await withTransaction(async () => {
      const { items: normalizedItems } = await validateReferences({ customer, items });
      const totals = computeTotals(normalizedItems);
      const invoiceNumber = await nextNumber('invoice', 'INV');

      const [invoice] = await Invoice.create([{
        invoiceNumber,
        customer,
        date,
        dueDate,
        docRef,
        paymentTerms,
        items: totals.items,
        subTotal: totals.subTotal,
        taxTotal: totals.taxTotal,
        grandTotal: totals.grandTotal,
        roundOff: totals.roundOff,
        status: 'DRAFT',
        notes,
        createdBy: req.user._id
      }]);

      if (postNow) await postInvoice(invoice._id, req.user._id);
      return invoice._id;
    });

    const populated = await Invoice.findById(invoiceId).populate('customer', 'name code');
    const stockWarnings = !postNow ? await checkDraftStockWarnings(populated.items) : [];
    const payload = populated.toObject();
    if (stockWarnings.length) payload.stockWarnings = stockWarnings;
    res.status(201).json(payload);
  } catch (err) {
    next(err);
  }
};

exports.update = async (req, res, next) => {
  try {
    const { customer, date, dueDate, docRef, paymentTerms, items, notes, postNow } = req.body;
    if (!items || !items.length) return res.status(400).json({ message: 'At least one line item is required.' });
    // Non-admins with sales.manage may only save drafts.
    if (postNow && !isAdminRequest(req)) return res.status(403).json({ message: 'Only admins can post invoices. Save it as a draft instead.' });

    const invoiceId = await withTransaction(async () => {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) throw httpError(404, 'Invoice not found.');
      if (!isAdminRequest(req) && invoice.status !== 'DRAFT') throw httpError(403, 'Only admins can edit posted or voided invoices.');
      if (invoice.status === 'POSTING') throw httpError(400, 'Invoice is currently being posted. Try again shortly.');
      if (await Receipt.exists({ 'allocations.invoice': invoice._id })) {
        throw httpError(400, 'This invoice has receipts allocated to it. Delete those receipts first.');
      }
      if (await CreditNote.exists({ status: { $ne: 'VOID' }, 'allocations.invoice': invoice._id })) {
        throw httpError(400, 'This invoice has a credit note applied to it. Unapply or void the credit note first.');
      }

      // Validate the new content before touching the posted stock and journal,
      // so a rejected edit leaves the invoice exactly as it was.
      const { items: normalizedItems } = await validateReferences({ customer, items });
      const totals = computeTotals(normalizedItems);

      // For posted invoices (including paid ones), reverse existing journal and stock entries before applying edits
      if (POSTED_STATUSES.includes(invoice.status)) {
        await returnInvoiceStock(invoice, req.user._id, `Admin edit reversal of ${invoice.invoiceNumber}`);
        if (invoice.journalEntry) {
          await reverseJournal(invoice.journalEntry, { createdBy: req.user._id });
          invoice.journalEntry = null;
        }
        invoice.status = 'DRAFT';
      } else if (invoice.status === 'VOID') {
        // Void already reversed journal and stock — just reset to DRAFT
        invoice.status = 'DRAFT';
        invoice.journalEntry = null;
      }

      invoice.customer = customer;
      invoice.date = date;
      invoice.dueDate = dueDate;
      invoice.docRef = docRef;
      invoice.paymentTerms = paymentTerms;
      invoice.items = totals.items;
      invoice.subTotal = totals.subTotal;
      invoice.taxTotal = totals.taxTotal;
      invoice.grandTotal = totals.grandTotal;
      invoice.roundOff = totals.roundOff;
      invoice.notes = notes;
      await invoice.save();

      if (postNow) await postInvoice(invoice._id, req.user._id);
      return invoice._id;
    });

    const populated = await Invoice.findById(invoiceId).populate('customer', 'name code');
    const stockWarnings = !postNow ? await checkDraftStockWarnings(populated.items) : [];
    const payload = populated.toObject();
    if (stockWarnings.length) payload.stockWarnings = stockWarnings;
    res.json(payload);
  } catch (err) {
    next(err);
  }
};

exports.post = async (req, res, next) => {
  try {
    const invoice = await withTransaction(() => postInvoice(req.params.id, req.user._id));
    res.json(invoice);
  } catch (err) {
    next(err);
  }
};

/*
  Claims the DRAFT -> POSTING transition atomically (a single findOneAndUpdate
  filtered on status: 'DRAFT') before doing any work, so two concurrent post
  requests for the same invoice can't both proceed — the loser gets a clean
  400 instead of creating a duplicate journal entry / stock movement. If
  anything fails after the claim, the invoice is reverted to DRAFT so the
  user can retry.
*/
async function postInvoice(invoiceId, userId) {
  const invoice = await Invoice.findOneAndUpdate(
    { _id: invoiceId, status: 'DRAFT' },
    { status: 'POSTING' },
    { new: true }
  );
  if (!invoice) {
    const existing = await Invoice.findById(invoiceId);
    const err = new Error(
      existing ? 'Only draft invoices can be posted.' : 'Invoice not found.'
    );
    err.statusCode = existing ? 400 : 404;
    throw err;
  }

  const startedAt = new Date();
  try {
    const ar = await getAccountByCode(SYS.ACCOUNTS_RECEIVABLE);
    const customerDoc = await Customer.findById(invoice.customer);
    const arAccountId = customerDoc?.receivableAccount || ar._id;
    const salesRevenue = await getAccountByCode(SYS.SALES_REVENUE);
    const salesTaxPayable = await getAccountByCode(SYS.SALES_TAX_PAYABLE);
    const inventoryAsset = await getAccountByCode(SYS.INVENTORY_ASSET);
    const cogs = await getAccountByCode(SYS.COST_OF_GOODS_SOLD);

    const discountTotal = round2(invoice.items.reduce((s, it) => s + lineDiscountAmount(it), 0));
    const grossSubTotal = round2(invoice.subTotal + discountTotal);

    // Preload products once so both revenue and COGS/inventory can honor per-product account overrides
    const productCache = new Map();
    for (const item of invoice.items) {
      const pid = String(item.product);
      if (!productCache.has(pid)) {
        productCache.set(pid, await Product.findById(item.product));
      }
    }

    const revByAccount = {};
    for (const item of invoice.items) {
      const product = productCache.get(String(item.product));
      const revAcctId = String(product?.salesAccount || salesRevenue._id);
      const grossLine = round2((item.quantity || 0) * (item.unitPrice || 0));
      revByAccount[revAcctId] = round2((revByAccount[revAcctId] || 0) + grossLine);
    }

    const lines = [
      { account: arAccountId, debit: invoice.grandTotal, credit: 0, memo: `Invoice ${invoice.invoiceNumber}` },
    ];
    for (const [revAcctId, revAmt] of Object.entries(revByAccount)) {
      if (revAmt > 0) {
        lines.push({ account: revAcctId, debit: 0, credit: revAmt, memo: `Invoice ${invoice.invoiceNumber}` });
      }
    }
    // Fallback if invoice.items was empty
    if (Object.keys(revByAccount).length === 0 && grossSubTotal > 0) {
      lines.push({ account: salesRevenue._id, debit: 0, credit: grossSubTotal, memo: `Invoice ${invoice.invoiceNumber}` });
    }
    if (discountTotal > 0) {
      const discountAllowed = await getOrCreateSystemAccount(SYS.DISCOUNT_ALLOWED, {
        name: 'Discount Allowed',
        namePattern: /discount/i,
        type: 'EXPENSE',
        subType: 'Operating Expense',
        normalBalance: 'debit'
      });
      lines.push({
        account: discountAllowed._id,
        debit: discountTotal,
        credit: 0,
        memo: `Discount on invoice ${invoice.invoiceNumber}`
      });
    }
    if (invoice.taxTotal > 0) {
      lines.push({ account: salesTaxPayable._id, debit: 0, credit: invoice.taxTotal, memo: `Output tax ${invoice.invoiceNumber}` });
    }
    // Rounded up → the customer owes a little more (credit); rounded down → a little less (debit).
    if (invoice.roundOff) {
      const roundOff = await getOrCreateSystemAccount(SYS.ROUND_OFF, {
        name: 'Round Off',
        namePattern: /round/i,
        type: 'EXPENSE',
        subType: 'Operating Expense',
        normalBalance: 'debit'
      });
      lines.push({
        account: roundOff._id,
        debit: invoice.roundOff < 0 ? -invoice.roundOff : 0,
        credit: invoice.roundOff > 0 ? invoice.roundOff : 0,
        memo: `Round off ${invoice.invoiceNumber}`
      });
    }

    // COGS + inventory reduction for stock items (grouped by per-product account overrides)
    const cogsByAccount = {};
    const invByAccount = {};
    for (const item of invoice.items) {
      const product = productCache.get(String(item.product));
      if (product && product.type === 'STOCK') {
        // If product.costPrice is not set, fall back to the most recent
        // incoming stock movement's unitCost so COGS can be posted.
        let unitCost = product.costPrice;
        if (!unitCost) {
          const lastIn = await StockMovement.findOne({ product: item.product, direction: 'IN', unitCost: { $gt: 0 } }).sort({ date: -1 });
          if (lastIn) unitCost = lastIn.unitCost;
        }
        const cost = round2((unitCost || 0) * item.quantity);
        if (cost > 0) {
          const cogsAcctId = String(product.cogsAccount || cogs._id);
          const invAcctId = String(product.inventoryAccount || inventoryAsset._id);
          cogsByAccount[cogsAcctId] = round2((cogsByAccount[cogsAcctId] || 0) + cost);
          invByAccount[invAcctId] = round2((invByAccount[invAcctId] || 0) + cost);
        }
        await recordMovement({
          product: item.product,
          warehouse: item.warehouse,
          direction: 'OUT',
          quantity: item.quantity,
          unitCost,
          sourceType: 'INVOICE',
          sourceId: invoice._id,
          note: `Invoice ${invoice.invoiceNumber}`,
          createdBy: userId
        });
      }
    }
    for (const [cogsAcctId, amt] of Object.entries(cogsByAccount)) {
      if (amt > 0) lines.push({ account: cogsAcctId, debit: amt, credit: 0, memo: `COGS ${invoice.invoiceNumber}` });
    }
    for (const [invAcctId, amt] of Object.entries(invByAccount)) {
      if (amt > 0) lines.push({ account: invAcctId, debit: 0, credit: amt, memo: `COGS ${invoice.invoiceNumber}` });
    }

    const entry = await postJournal({
      date: invoice.date,
      sourceType: 'INVOICE',
      sourceId: invoice._id,
      reference: invoice.invoiceNumber,
      narration: `Sales invoice ${invoice.invoiceNumber}`,
      lines,
      createdBy: userId
    });

    invoice.status = 'POSTED';
    invoice.journalEntry = entry._id;
    await invoice.save();
    return invoice;
  } catch (err) {
    // Put back any stock this failed attempt already took out, otherwise a
    // retry would deduct it a second time.
    await rollbackMovements({ sourceType: 'INVOICE', sourceId: invoice._id, since: startedAt }).catch(() => {});
    invoice.status = 'DRAFT';
    await invoice.save().catch(() => {});
    throw err;
  }
}

exports.void = async (req, res, next) => {
  try {
    const invoice = await withTransaction(async () => {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) throw httpError(404, 'Invoice not found.');
      if (invoice.status === 'VOID') throw httpError(400, 'This invoice has already been voided.');
      if (invoice.status === 'DRAFT') throw httpError(400, 'Draft invoices have nothing to void — delete them instead.');
      if (invoice.status === 'POSTING') throw httpError(400, 'Invoice is currently being posted. Try again shortly.');
      if (invoice.amountPaid > 0) throw httpError(400, 'Cannot void an invoice that has receipts or credit notes applied to it.');

      // Return the stock that was deducted when the invoice was posted.
      await returnInvoiceStock(invoice, req.user._id, `Void of invoice ${invoice.invoiceNumber}`);

      if (invoice.journalEntry) {
        await reverseJournal(invoice.journalEntry, { createdBy: req.user._id });
      }
      invoice.status = 'VOID';
      await invoice.save();
      return invoice;
    });
    res.json(invoice);
  } catch (err) {
    next(err);
  }
};

exports.postInvoice = postInvoice;

exports.remove = async (req, res, next) => {
  try {
    await withTransaction(async () => {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) throw httpError(404, 'Invoice not found.');
      if (invoice.status === 'POSTING') throw httpError(400, 'Invoice is currently being posted. Try again shortly.');
      if (await Receipt.exists({ 'allocations.invoice': invoice._id })) {
        throw httpError(400, 'This invoice has receipts allocated to it. Delete those receipts first.');
      }
      if (await CreditNote.exists({ status: { $ne: 'VOID' }, 'allocations.invoice': invoice._id })) {
        throw httpError(400, 'This invoice has a credit note applied to it. Unapply or void the credit note first.');
      }

      // For posted invoices (including paid ones), reverse journal and stock entries before deleting
      if (POSTED_STATUSES.includes(invoice.status)) {
        await returnInvoiceStock(invoice, req.user._id, `Admin deletion of invoice ${invoice.invoiceNumber}`);
        if (invoice.journalEntry) {
          await reverseJournal(invoice.journalEntry, { createdBy: req.user._id });
        }
      }
      // VOID invoices already have their journal and stock reversed — safe to delete directly

      // An order converted into this invoice becomes open again, so it can be re-invoiced.
      await Order.updateMany({ invoice: invoice._id }, { invoice: null, amountInvoiced: 0, status: 'OPEN' });
      await invoice.deleteOne();
    });
    res.json({ message: 'Invoice deleted.' });
  } catch (err) {
    next(err);
  }
};
