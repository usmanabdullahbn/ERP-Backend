const Account = require('../models/Account');
const JournalEntry = require('../models/JournalEntry');
const Product = require('../models/Product');
const Invoice = require('../models/Invoice');
const CreditNote = require('../models/CreditNote');
const Bill = require('../models/Bill');
const DebitNote = require('../models/DebitNote');
const Receipt = require('../models/Receipt');
const Payment = require('../models/Payment');
const Customer = require('../models/Customer');
const Supplier = require('../models/Supplier');
const Order = require('../models/Order');
const PurchaseOrder = require('../models/PurchaseOrder');
const BankAccount = require('../models/BankAccount');
const BankTransaction = require('../models/BankTransaction');
const StockMovement = require('../models/StockMovement');
const Warehouse = require('../models/Warehouse');
const Assembly = require('../models/Assembly');
const ProjectSettlement = require('../models/ProjectSettlement');
require('../models/User');
const { round2 } = require('../services/ledgerService');

/*
  Date-only query params (e.g. "2026-08-18") must be parsed in local time and
  widened to the full day, not left at UTC midnight — otherwise a "to"/"asOf"
  filter silently excludes same-day transactions that happened after 00:00.
*/
function startOfDay(value) {
  if (!value) return null;
  const [year, month, day] = value.split('-').map(Number);
  return new Date(year, month - 1, day);
}
function endOfDay(value) {
  const d = startOfDay(value);
  if (!d) return null;
  d.setHours(23, 59, 59, 999);
  return d;
}

/*
  Report filter dropdowns are multi-select — a filter query param may carry
  several ids as a comma-separated list (e.g. "?customerId=a,b,c"). Returns
  null when nothing was passed, so callers can tell "no filter" apart from
  "filter matched nothing" without an extra check.
*/
function parseIdList(value) {
  if (!value) return null;
  const ids = String(value).split(',').map((s) => s.trim()).filter(Boolean);
  return ids.length ? ids : null;
}

/* Sums debit - credit per account for every journal line dated strictly before `date`, in one query. */
async function openingBalancesByAccount(date) {
  if (!date) return {};
  const result = await JournalEntry.aggregate([
    { $match: { date: { $lt: startOfDay(date) } } },
    { $unwind: '$lines' },
    { $group: { _id: '$lines.account', debit: { $sum: '$lines.debit' }, credit: { $sum: '$lines.credit' } } }
  ]);
  const map = {};
  for (const r of result) {
    map[r._id.toString()] = round2(r.debit - r.credit);
  }
  return map;
}

/* Builds a map of accountId -> { debit, credit } totals within an optional date range. */
async function accountTotals({ from, to } = {}) {
  const filter = {};
  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = startOfDay(from);
    if (to) filter.date.$lte = endOfDay(to);
  }
  const entries = await JournalEntry.find(filter);
  const totals = {};
  for (const e of entries) {
    for (const l of e.lines) {
      const key = l.account.toString();
      if (!totals[key]) totals[key] = { debit: 0, credit: 0 };
      totals[key].debit += l.debit;
      totals[key].credit += l.credit;
    }
  }
  return totals;
}

async function computeTrialBalance({ from, to } = {}) {
  const totals = await accountTotals({ from, to });
  const accounts = await Account.find({ isActive: true }).sort({ code: 1 });

  let totalDebit = 0;
  let totalCredit = 0;
  const rows = accounts.map((a) => {
    const t = totals[a._id.toString()] || { debit: 0, credit: 0 };
    const net = t.debit - t.credit;
    const debitBal = net > 0 ? round2(net) : 0;
    const creditBal = net < 0 ? round2(-net) : 0;
    totalDebit += debitBal;
    totalCredit += creditBal;
    return { code: a.code, name: a.name, type: a.type, debit: debitBal, credit: creditBal };
  }).filter((r) => r.debit !== 0 || r.credit !== 0);

  return { rows, totalDebit: round2(totalDebit), totalCredit: round2(totalCredit) };
}

exports.trialBalance = async (req, res, next) => {
  try {
    const { from, to } = req.query;
    res.json(await computeTrialBalance({ from, to }));
  } catch (err) {
    next(err);
  }
};

async function computeProfitAndLoss({ from, to } = {}) {
  const totals = await accountTotals({ from, to });
  const accounts = await Account.find({ type: { $in: ['INCOME', 'EXPENSE'] }, isActive: true }).sort({ code: 1 });

  const income = [];
  const expense = [];
  const salesRevenue = [];
  const salesDiscounts = [];
  const cogs = [];
  const purchaseDiscounts = [];
  const otherIncome = [];
  const operatingExpenses = [];

  let totalIncome = 0;
  let totalExpense = 0;
  let grossSales = 0;
  let totalSalesDiscounts = 0;
  let grossCogs = 0;
  let totalPurchaseDiscounts = 0;
  let totalOtherIncome = 0;
  let totalOperatingExpenses = 0;

  const tradingSalesRows = [];
  const tradingCogsRows = [];
  let tradingSales = 0;
  let tradingCogs = 0;

  for (const a of accounts) {
    const t = totals[a._id.toString()] || { debit: 0, credit: 0 };
    if (a.type === 'INCOME') {
      const amount = round2(t.credit - t.debit);
      const row = { _id: a._id, code: a.code, name: a.name, subType: a.subType || '', amount };
      if (amount !== 0) {
        income.push(row);
        totalIncome += amount;
      }
      if (a.subType === 'Trading Income') {
        tradingSalesRows.push(row);
        tradingSales = round2(tradingSales + amount);
      } else if (a.code === '4000' || a.subType === 'Operating Income') {
        salesRevenue.push(row);
        grossSales += amount;
      } else if (a.code === '4400' || a.code === '4450' || a.subType === 'Purchase Return') {
        purchaseDiscounts.push(row);
        totalPurchaseDiscounts += amount;
      } else {
        otherIncome.push(row);
        totalOtherIncome += amount;
      }
    } else {
      const amount = round2(t.debit - t.credit);
      const row = { _id: a._id, code: a.code, name: a.name, subType: a.subType || '', amount };
      if (amount !== 0) {
        expense.push(row);
        totalExpense += amount;
      }
      if (a.subType === 'Trading COGS') {
        tradingCogsRows.push(row);
        tradingCogs = round2(tradingCogs + amount);
      } else if (a.code === '5700' || a.code === '4050' || a.subType === 'Sales Return') {
        salesDiscounts.push(row);
        totalSalesDiscounts += amount;
      } else if (a.code === '5000' || a.code === '5800' || a.code === '5900' || a.subType === 'COGS') {
        cogs.push(row);
        grossCogs += amount;
      } else {
        operatingExpenses.push(row);
        totalOperatingExpenses += amount;
      }
    }
  }

  grossSales = round2(grossSales);
  totalSalesDiscounts = round2(totalSalesDiscounts);
  const netSales = round2(grossSales - totalSalesDiscounts);

  grossCogs = round2(grossCogs);
  totalPurchaseDiscounts = round2(totalPurchaseDiscounts);
  const netCogs = round2(grossCogs - totalPurchaseDiscounts);

  const grossProfit = round2(netSales - netCogs);
  const grossMarginPct = grossSales !== 0 ? round2((grossProfit / grossSales) * 100) : 0;

  totalOperatingExpenses = round2(totalOperatingExpenses);
  totalOtherIncome = round2(totalOtherIncome);
  const operatingProfit = round2(grossProfit - totalOperatingExpenses);
  const netProfit = round2(totalIncome - totalExpense);
  const netMarginPct = grossSales !== 0 ? round2((netProfit / grossSales) * 100) : 0;

  return {
    income,
    expense,
    totalIncome: round2(totalIncome),
    totalExpense: round2(totalExpense),
    salesRevenue,
    salesDiscounts,
    grossSales,
    totalSalesDiscounts,
    netSales,
    cogs,
    purchaseDiscounts,
    grossCogs,
    totalPurchaseDiscounts,
    netCogs,
    grossProfit,
    grossMarginPct,
    operatingExpenses,
    totalOperatingExpenses,
    operatingProfit,
    otherIncome,
    totalOtherIncome,
    tradingSummary: {
      salesRows: tradingSalesRows,
      cogsRows: tradingCogsRows,
      sales: tradingSales,
      cogs: tradingCogs,
      netProfit: round2(tradingSales - tradingCogs)
    },
    netProfit,
    netMarginPct
  };
}

exports.profitAndLoss = async (req, res, next) => {
  try {
    const { from, to } = req.query;
    res.json(await computeProfitAndLoss({ from, to }));
  } catch (err) {
    next(err);
  }
};

async function computeSalesProfitLoss({ from, to, customerId, productId } = {}) {
  const filter = { status: { $in: ['POSTED', 'PARTIALLY_PAID', 'PAID'] } };
  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = startOfDay(from);
    if (to) filter.date.$lte = endOfDay(to);
  }
  const customerIds = parseIdList(customerId);
  if (customerIds) filter.customer = { $in: customerIds };
  const productIds = parseIdList(productId);
  if (productIds) filter['items.product'] = { $in: productIds };

  const invoices = await Invoice.find(filter)
    .populate('customer', 'name code')
    .populate('journalEntry', 'entryNumber')
    .populate('items.product', 'name sku unit type costPrice')
    .sort({ date: -1, createdAt: -1 });

  const invoiceIds = invoices.map((i) => i._id);
  const movements = invoiceIds.length
    ? await StockMovement.find({
        sourceType: 'INVOICE',
        sourceId: { $in: invoiceIds },
        direction: 'OUT'
      }).sort({ createdAt: 1 })
    : [];

  const movementMap = {};
  for (const m of movements) {
    const key = `${m.sourceId}_${m.product}`;
    if (!movementMap[key]) movementMap[key] = [];
    movementMap[key].push(Number(m.unitCost || 0));
  }

  const productSet = productIds ? new Set(productIds.map(String)) : null;
  const invoiceRows = [];
  const productMap = new Map();
  const customerMap = new Map();

  let totalQty = 0;
  let totalGrossSale = 0;
  let totalDiscount = 0;
  let totalNetSale = 0;
  let totalTax = 0;
  let totalCogs = 0;

  for (const inv of invoices) {
    let invQty = 0;
    let invGross = 0;
    let invDiscount = 0;
    let invNet = 0;
    let invTax = 0;
    let invCogs = 0;
    const invLines = [];

    for (const item of inv.items) {
      const prod = item.product;
      const prodIdStr = prod?._id ? String(prod._id) : String(item.product || '');
      if (productSet && !productSet.has(prodIdStr)) continue;

      const qty = Number(item.quantity || 0);
      const unitPrice = Number(item.unitPrice || 0);
      const discountRate = Number(item.discountRate || 0);
      const taxRate = Number(item.taxRate || 0);

      const grossSale = round2(qty * unitPrice);
      const discount = round2((grossSale * discountRate) / 100);
      const netSale = round2(grossSale - discount);
      const tax = round2((netSale * taxRate) / 100);

      let unitCost = 0;
      const mKey = `${inv._id}_${prodIdStr}`;
      if (movementMap[mKey] && movementMap[mKey].length > 0) {
        unitCost = movementMap[mKey].shift();
      } else if (prod && prod.type === 'STOCK') {
        unitCost = Number(prod.costPrice || 0);
      }

      const cogs = round2(qty * unitCost);
      const grossProfit = round2(netSale - cogs);
      const marginPct = grossSale !== 0 ? round2((grossProfit / grossSale) * 100) : 0;

      invQty = round2(invQty + qty);
      invGross = round2(invGross + grossSale);
      invDiscount = round2(invDiscount + discount);
      invNet = round2(invNet + netSale);
      invTax = round2(invTax + tax);
      invCogs = round2(invCogs + cogs);

      invLines.push({
        productId: prodIdStr,
        sku: prod?.sku || '—',
        productName: prod?.name || item.description || 'Unknown Item',
        unit: prod?.unit || 'pcs',
        quantity: qty,
        unitPrice,
        discountRate,
        grossSale,
        discount,
        netSale,
        unitCost: round2(unitCost),
        cogs,
        grossProfit,
        marginPct
      });

      if (!productMap.has(prodIdStr)) {
        productMap.set(prodIdStr, {
          _id: prodIdStr,
          sku: prod?.sku || '—',
          productName: prod?.name || item.description || 'Unknown Item',
          unit: prod?.unit || 'pcs',
          type: prod?.type || 'STOCK',
          invoices: new Set(),
          quantity: 0,
          grossSale: 0,
          discount: 0,
          netSale: 0,
          cogs: 0,
          grossProfit: 0
        });
      }
      const pAgg = productMap.get(prodIdStr);
      pAgg.invoices.add(String(inv._id));
      pAgg.quantity = round2(pAgg.quantity + qty);
      pAgg.grossSale = round2(pAgg.grossSale + grossSale);
      pAgg.discount = round2(pAgg.discount + discount);
      pAgg.netSale = round2(pAgg.netSale + netSale);
      pAgg.cogs = round2(pAgg.cogs + cogs);
      pAgg.grossProfit = round2(pAgg.netSale - pAgg.cogs);
    }

    if (invLines.length === 0) continue;

    const invProfit = round2(invNet - invCogs);
    const invMarginPct = invGross !== 0 ? round2((invProfit / invGross) * 100) : 0;

    invoiceRows.push({
      _id: inv._id,
      date: inv.date,
      invoiceNumber: inv.invoiceNumber,
      status: inv.status,
      customerId: inv.customer?._id || null,
      customerCode: inv.customer?.code || '',
      customerName: inv.customer?.name || 'Unknown',
      jvId: inv.journalEntry?._id || null,
      jvNumber: inv.journalEntry?.entryNumber || '',
      itemCount: invLines.length,
      quantity: invQty,
      grossSale: invGross,
      discount: invDiscount,
      netSale: invNet,
      tax: invTax,
      cogs: invCogs,
      grossProfit: invProfit,
      marginPct: invMarginPct,
      items: invLines
    });

    const custIdStr = inv.customer?._id ? String(inv.customer._id) : 'unknown';
    if (!customerMap.has(custIdStr)) {
      customerMap.set(custIdStr, {
        _id: custIdStr,
        customerCode: inv.customer?.code || '—',
        customerName: inv.customer?.name || 'Unknown',
        invoiceCount: 0,
        quantity: 0,
        grossSale: 0,
        discount: 0,
        netSale: 0,
        cogs: 0,
        grossProfit: 0
      });
    }
    const cAgg = customerMap.get(custIdStr);
    cAgg.invoiceCount += 1;
    cAgg.quantity = round2(cAgg.quantity + invQty);
    cAgg.grossSale = round2(cAgg.grossSale + invGross);
    cAgg.discount = round2(cAgg.discount + invDiscount);
    cAgg.netSale = round2(cAgg.netSale + invNet);
    cAgg.cogs = round2(cAgg.cogs + invCogs);
    cAgg.grossProfit = round2(cAgg.netSale - cAgg.cogs);

    totalQty = round2(totalQty + invQty);
    totalGrossSale = round2(totalGrossSale + invGross);
    totalDiscount = round2(totalDiscount + invDiscount);
    totalNetSale = round2(totalNetSale + invNet);
    totalTax = round2(totalTax + invTax);
    totalCogs = round2(totalCogs + invCogs);
  }

  // Deduct posted Credit Notes / Sales Returns so Sales Profit & Margin reconciles with P&L
  const cnFilter = {
    status: { $in: ['POSTED', 'PARTIALLY_APPLIED', 'APPLIED'] },
    ...(filter.date ? { date: filter.date } : {}),
    ...(customerIds ? { customer: { $in: customerIds } } : {}),
    ...(productIds ? { 'items.product': { $in: productIds } } : {})
  };
  const creditNotes = await CreditNote.find(cnFilter)
    .populate('customer', 'name code')
    .populate('journalEntry', 'entryNumber')
    .populate('items.product', 'name sku unit type costPrice')
    .sort({ date: -1, createdAt: -1 });

  const cnIds = creditNotes.map((cn) => cn._id);
  const cnMovements = cnIds.length
    ? await StockMovement.find({
        sourceType: 'CREDIT_NOTE',
        sourceId: { $in: cnIds },
        direction: 'IN'
      }).sort({ createdAt: 1 })
    : [];

  const cnMoveMap = {};
  for (const m of cnMovements) {
    const key = `${m.sourceId}_${m.product}`;
    if (!cnMoveMap[key]) cnMoveMap[key] = [];
    cnMoveMap[key].push(Number(m.unitCost || 0));
  }

  for (const cn of creditNotes) {
    let cnQty = 0;
    let cnGross = 0;
    let cnDiscount = 0;
    let cnNet = 0;
    let cnTax = 0;
    let cnCogs = 0;
    const cnLines = [];

    for (const item of cn.items || []) {
      const prod = item.product;
      const prodIdStr = prod?._id ? String(prod._id) : String(item.product || '');
      if (productSet && !productSet.has(prodIdStr)) continue;

      const qty = Number(item.quantity || 0);
      const unitPrice = Number(item.unitPrice || 0);
      const discountRate = Number(item.discountRate || 0);
      const taxRate = Number(item.taxRate || 0);

      const grossSale = round2(qty * unitPrice);
      const discount = round2((grossSale * discountRate) / 100);
      const netSale = round2(grossSale - discount);
      const tax = round2((netSale * taxRate) / 100);

      let unitCost = 0;
      if (cn.returnStock) {
        const mKey = `${cn._id}_${prodIdStr}`;
        if (cnMoveMap[mKey] && cnMoveMap[mKey].length > 0) {
          unitCost = cnMoveMap[mKey].shift();
        } else if (prod && prod.type === 'STOCK') {
          unitCost = Number(prod.costPrice || 0);
        }
      }

      const cogs = round2(qty * unitCost);
      const grossProfit = round2(netSale - cogs);
      const marginPct = grossSale !== 0 ? round2((grossProfit / grossSale) * 100) : 0;

      const signedQty = cn.returnStock ? -qty : 0;
      cnQty = round2(cnQty + signedQty);
      cnGross = round2(cnGross - grossSale);
      cnDiscount = round2(cnDiscount - discount);
      cnNet = round2(cnNet - netSale);
      cnTax = round2(cnTax - tax);
      cnCogs = round2(cnCogs - cogs);

      cnLines.push({
        productId: prodIdStr,
        sku: prod?.sku || '—',
        productName: prod?.name || item.description || 'Unknown Item',
        unit: prod?.unit || 'pcs',
        quantity: signedQty,
        unitPrice,
        discountRate,
        grossSale: -grossSale,
        discount: -discount,
        netSale: -netSale,
        unitCost: round2(unitCost),
        cogs: -cogs,
        grossProfit: -grossProfit,
        marginPct: -marginPct
      });

      if (!productMap.has(prodIdStr)) {
        productMap.set(prodIdStr, {
          _id: prodIdStr,
          sku: prod?.sku || '—',
          productName: prod?.name || item.description || 'Unknown Item',
          unit: prod?.unit || 'pcs',
          type: prod?.type || 'STOCK',
          invoices: new Set(),
          quantity: 0,
          grossSale: 0,
          discount: 0,
          netSale: 0,
          cogs: 0,
          grossProfit: 0
        });
      }
      const pAgg = productMap.get(prodIdStr);
      pAgg.quantity = round2(pAgg.quantity + signedQty);
      pAgg.grossSale = round2(pAgg.grossSale - grossSale);
      pAgg.discount = round2(pAgg.discount - discount);
      pAgg.netSale = round2(pAgg.netSale - netSale);
      pAgg.cogs = round2(pAgg.cogs - cogs);
      pAgg.grossProfit = round2(pAgg.netSale - pAgg.cogs);
    }

    if (cnLines.length === 0) continue;

    const cnProfit = round2(cnNet - cnCogs);
    const cnMarginPct = cnGross !== 0 ? round2((cnProfit / Math.abs(cnGross)) * 100) : 0;

    invoiceRows.push({
      _id: cn._id,
      docType: 'CREDIT_NOTE',
      returnStock: Boolean(cn.returnStock),
      date: cn.date,
      invoiceNumber: cn.creditNoteNumber,
      status: cn.status,
      customerId: cn.customer?._id || null,
      customerCode: cn.customer?.code || '',
      customerName: cn.customer?.name || 'Unknown',
      jvId: cn.journalEntry?._id || null,
      jvNumber: cn.journalEntry?.entryNumber || '',
      itemCount: cnLines.length,
      quantity: cnQty,
      grossSale: cnGross,
      discount: cnDiscount,
      netSale: cnNet,
      tax: cnTax,
      cogs: cnCogs,
      grossProfit: cnProfit,
      marginPct: cnMarginPct,
      items: cnLines
    });

    const custIdStr = cn.customer?._id ? String(cn.customer._id) : 'unknown';
    if (!customerMap.has(custIdStr)) {
      customerMap.set(custIdStr, {
        _id: custIdStr,
        customerCode: cn.customer?.code || '—',
        customerName: cn.customer?.name || 'Unknown',
        invoiceCount: 0,
        quantity: 0,
        grossSale: 0,
        discount: 0,
        netSale: 0,
        cogs: 0,
        grossProfit: 0
      });
    }
    const cAgg = customerMap.get(custIdStr);
    cAgg.quantity = round2(cAgg.quantity + cnQty);
    cAgg.grossSale = round2(cAgg.grossSale + cnGross);
    cAgg.discount = round2(cAgg.discount + cnDiscount);
    cAgg.netSale = round2(cAgg.netSale + cnNet);
    cAgg.cogs = round2(cAgg.cogs + cnCogs);
    cAgg.grossProfit = round2(cAgg.netSale - cAgg.cogs);

    totalQty = round2(totalQty + cnQty);
    totalGrossSale = round2(totalGrossSale + cnGross);
    totalDiscount = round2(totalDiscount + cnDiscount);
    totalNetSale = round2(totalNetSale + cnNet);
    totalTax = round2(totalTax + cnTax);
    totalCogs = round2(totalCogs + cnCogs);
  }

  invoiceRows.sort((a, b) => new Date(b.date) - new Date(a.date));

  const productRows = Array.from(productMap.values())
    .map((p) => ({
      _id: p._id,
      sku: p.sku,
      productName: p.productName,
      unit: p.unit,
      type: p.type,
      invoiceCount: p.invoices.size,
      quantity: p.quantity,
      grossSale: p.grossSale,
      discount: p.discount,
      netSale: p.netSale,
      cogs: p.cogs,
      grossProfit: p.grossProfit,
      marginPct: p.grossSale !== 0 ? round2((p.grossProfit / p.grossSale) * 100) : 0
    }))
    .sort((a, b) => b.grossProfit - a.grossProfit);

  const customerRows = Array.from(customerMap.values())
    .map((c) => ({
      ...c,
      marginPct: c.grossSale !== 0 ? round2((c.grossProfit / c.grossSale) * 100) : 0
    }))
    .sort((a, b) => b.grossProfit - a.grossProfit);

  const totalGrossProfit = round2(totalNetSale - totalCogs);
  const totalMarginPct = totalGrossSale !== 0 ? round2((totalGrossProfit / totalGrossSale) * 100) : 0;

  return {
    summary: {
      invoiceCount: invoiceRows.length,
      productCount: productRows.length,
      customerCount: customerRows.length,
      quantity: totalQty,
      grossSale: totalGrossSale,
      discount: totalDiscount,
      netSale: totalNetSale,
      tax: totalTax,
      cogs: totalCogs,
      grossProfit: totalGrossProfit,
      marginPct: totalMarginPct
    },
    invoiceRows,
    productRows,
    customerRows
  };
}

exports.salesProfitLoss = async (req, res, next) => {
  try {
    const { from, to, customerId, productId } = req.query;
    res.json(await computeSalesProfitLoss({ from, to, customerId, productId }));
  } catch (err) {
    next(err);
  }
};

function formatDateKey(dateVal) {
  const d = new Date(dateVal);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatMonthKey(dateVal) {
  const d = new Date(dateVal);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function formatMonthLabel(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  const d = new Date(y, m - 1, 1);
  return d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
}

async function computeSalesSummary({ from, to, customerId, productId } = {}) {
  const filter = { status: { $in: ['POSTED', 'PARTIALLY_PAID', 'PAID'] } };
  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = startOfDay(from);
    if (to) filter.date.$lte = endOfDay(to);
  }
  const customerIds = parseIdList(customerId);
  if (customerIds) filter.customer = { $in: customerIds };
  const productIds = parseIdList(productId);
  if (productIds) filter['items.product'] = { $in: productIds };

  const invoices = await Invoice.find(filter)
    .populate('customer', 'name code')
    .populate('journalEntry', 'entryNumber')
    .populate('items.product', 'name sku unit category type')
    .sort({ date: -1, createdAt: -1 });

  const productSet = productIds ? new Set(productIds.map(String)) : null;
  const invoiceRows = [];
  const productMap = new Map();
  const customerMap = new Map();
  const dayMap = new Map();
  const monthMap = new Map();

  let totalQty = 0;
  let totalGrossAmount = 0;
  let totalDiscount = 0;
  let totalNetAmount = 0;
  let totalTax = 0;
  let totalGrandTotal = 0;
  let totalAmountPaid = 0;
  let totalBalanceDue = 0;

  for (const inv of invoices) {
    let invQty = 0;
    let invGross = 0;
    let invDiscount = 0;
    let invNet = 0;
    let invTax = 0;
    let invLineGrand = 0;
    const invLines = [];

    for (const item of inv.items) {
      const prod = item.product;
      const prodIdStr = prod?._id ? String(prod._id) : String(item.product || '');
      if (productSet && !productSet.has(prodIdStr)) continue;

      const qty = Number(item.quantity || 0);
      const unitPrice = Number(item.unitPrice || 0);
      const discountRate = Number(item.discountRate || 0);
      const taxRate = Number(item.taxRate || 0);

      const grossAmount = round2(qty * unitPrice);
      const discount = round2((grossAmount * discountRate) / 100);
      const netAmount = round2(grossAmount - discount);
      const tax = round2((netAmount * taxRate) / 100);
      const lineTotal = round2(netAmount + tax);

      invQty = round2(invQty + qty);
      invGross = round2(invGross + grossAmount);
      invDiscount = round2(invDiscount + discount);
      invNet = round2(invNet + netAmount);
      invTax = round2(invTax + tax);
      invLineGrand = round2(invLineGrand + lineTotal);

      invLines.push({
        productId: prodIdStr,
        sku: prod?.sku || '—',
        productName: prod?.name || item.description || 'Unknown Item',
        category: prod?.category || '',
        unit: prod?.unit || 'pcs',
        quantity: qty,
        unitPrice,
        discountRate,
        taxRate,
        grossAmount,
        discount,
        netAmount,
        tax,
        lineTotal
      });

      if (!productMap.has(prodIdStr)) {
        productMap.set(prodIdStr, {
          _id: prodIdStr,
          sku: prod?.sku || '—',
          productName: prod?.name || item.description || 'Unknown Item',
          category: prod?.category || '',
          unit: prod?.unit || 'pcs',
          type: prod?.type || 'STOCK',
          invoices: new Set(),
          quantity: 0,
          grossAmount: 0,
          discount: 0,
          netAmount: 0,
          tax: 0,
          lineTotal: 0
        });
      }
      const pAgg = productMap.get(prodIdStr);
      pAgg.invoices.add(String(inv._id));
      pAgg.quantity = round2(pAgg.quantity + qty);
      pAgg.grossAmount = round2(pAgg.grossAmount + grossAmount);
      pAgg.discount = round2(pAgg.discount + discount);
      pAgg.netAmount = round2(pAgg.netAmount + netAmount);
      pAgg.tax = round2(pAgg.tax + tax);
      pAgg.lineTotal = round2(pAgg.lineTotal + lineTotal);
    }

    if (invLines.length === 0) continue;

    // When filtering by product subset, use filtered line sums; otherwise use exact document totals (which include roundOff)
    const isFullInvoice = !productSet || invLines.length === inv.items.length;
    const docGrandTotal = isFullInvoice ? round2(inv.grandTotal || 0) : invLineGrand;
    const docPaid = isFullInvoice ? round2(inv.amountPaid || 0) : round2(Math.min(docGrandTotal, Number(inv.amountPaid || 0)));
    const docBalanceDue = round2(Math.max(0, docGrandTotal - docPaid));

    invoiceRows.push({
      _id: inv._id,
      date: inv.date,
      dueDate: inv.dueDate,
      invoiceNumber: inv.invoiceNumber,
      docRef: inv.docRef || '',
      status: inv.status,
      customerId: inv.customer?._id || null,
      customerCode: inv.customer?.code || '—',
      customerName: inv.customer?.name || 'Unknown',
      jvId: inv.journalEntry?._id || null,
      jvNumber: inv.journalEntry?.entryNumber || '',
      itemCount: invLines.length,
      quantity: invQty,
      grossAmount: invGross,
      discount: invDiscount,
      netAmount: invNet,
      tax: invTax,
      roundOff: isFullInvoice ? round2(inv.roundOff || 0) : 0,
      grandTotal: docGrandTotal,
      amountPaid: docPaid,
      balanceDue: docBalanceDue,
      items: invLines
    });

    const custIdStr = inv.customer?._id ? String(inv.customer._id) : 'unknown';
    if (!customerMap.has(custIdStr)) {
      customerMap.set(custIdStr, {
        _id: custIdStr,
        customerCode: inv.customer?.code || '—',
        customerName: inv.customer?.name || 'Unknown',
        invoiceCount: 0,
        quantity: 0,
        grossAmount: 0,
        discount: 0,
        netAmount: 0,
        tax: 0,
        grandTotal: 0,
        amountPaid: 0,
        balanceDue: 0
      });
    }
    const cAgg = customerMap.get(custIdStr);
    cAgg.invoiceCount += 1;
    cAgg.quantity = round2(cAgg.quantity + invQty);
    cAgg.grossAmount = round2(cAgg.grossAmount + invGross);
    cAgg.discount = round2(cAgg.discount + invDiscount);
    cAgg.netAmount = round2(cAgg.netAmount + invNet);
    cAgg.tax = round2(cAgg.tax + invTax);
    cAgg.grandTotal = round2(cAgg.grandTotal + docGrandTotal);
    cAgg.amountPaid = round2(cAgg.amountPaid + docPaid);
    cAgg.balanceDue = round2(cAgg.balanceDue + docBalanceDue);

    const dayKey = formatDateKey(inv.date);
    if (!dayMap.has(dayKey)) {
      dayMap.set(dayKey, {
        _id: dayKey,
        date: dayKey,
        invoiceCount: 0,
        quantity: 0,
        grossAmount: 0,
        discount: 0,
        netAmount: 0,
        tax: 0,
        grandTotal: 0,
        amountPaid: 0,
        balanceDue: 0
      });
    }
    const dAgg = dayMap.get(dayKey);
    dAgg.invoiceCount += 1;
    dAgg.quantity = round2(dAgg.quantity + invQty);
    dAgg.grossAmount = round2(dAgg.grossAmount + invGross);
    dAgg.discount = round2(dAgg.discount + invDiscount);
    dAgg.netAmount = round2(dAgg.netAmount + invNet);
    dAgg.tax = round2(dAgg.tax + invTax);
    dAgg.grandTotal = round2(dAgg.grandTotal + docGrandTotal);
    dAgg.amountPaid = round2(dAgg.amountPaid + docPaid);
    dAgg.balanceDue = round2(dAgg.balanceDue + docBalanceDue);

    const monthKey = formatMonthKey(inv.date);
    if (!monthMap.has(monthKey)) {
      monthMap.set(monthKey, {
        _id: monthKey,
        month: monthKey,
        monthLabel: formatMonthLabel(monthKey),
        invoiceCount: 0,
        quantity: 0,
        grossAmount: 0,
        discount: 0,
        netAmount: 0,
        tax: 0,
        grandTotal: 0,
        amountPaid: 0,
        balanceDue: 0
      });
    }
    const mAgg = monthMap.get(monthKey);
    mAgg.invoiceCount += 1;
    mAgg.quantity = round2(mAgg.quantity + invQty);
    mAgg.grossAmount = round2(mAgg.grossAmount + invGross);
    mAgg.discount = round2(mAgg.discount + invDiscount);
    mAgg.netAmount = round2(mAgg.netAmount + invNet);
    mAgg.tax = round2(mAgg.tax + invTax);
    mAgg.grandTotal = round2(mAgg.grandTotal + docGrandTotal);
    mAgg.amountPaid = round2(mAgg.amountPaid + docPaid);
    mAgg.balanceDue = round2(mAgg.balanceDue + docBalanceDue);

    totalQty = round2(totalQty + invQty);
    totalGrossAmount = round2(totalGrossAmount + invGross);
    totalDiscount = round2(totalDiscount + invDiscount);
    totalNetAmount = round2(totalNetAmount + invNet);
    totalTax = round2(totalTax + invTax);
    totalGrandTotal = round2(totalGrandTotal + docGrandTotal);
    totalAmountPaid = round2(totalAmountPaid + docPaid);
    totalBalanceDue = round2(totalBalanceDue + docBalanceDue);
  }

  const productRows = Array.from(productMap.values())
    .map((p) => ({
      _id: p._id,
      sku: p.sku,
      productName: p.productName,
      category: p.category,
      unit: p.unit,
      type: p.type,
      invoiceCount: p.invoices.size,
      quantity: p.quantity,
      avgPrice: p.quantity !== 0 ? round2(p.netAmount / p.quantity) : 0,
      grossAmount: p.grossAmount,
      discount: p.discount,
      netAmount: p.netAmount,
      tax: p.tax,
      lineTotal: p.lineTotal
    }))
    .sort((a, b) => b.netAmount - a.netAmount);

  const customerRows = Array.from(customerMap.values()).sort((a, b) => b.grandTotal - a.grandTotal);
  const dailyRows = Array.from(dayMap.values()).sort((a, b) => b.date.localeCompare(a.date));
  const monthlyRows = Array.from(monthMap.values()).sort((a, b) => b.month.localeCompare(a.month));

  return {
    summary: {
      invoiceCount: invoiceRows.length,
      productCount: productRows.length,
      customerCount: customerRows.length,
      quantity: totalQty,
      grossAmount: totalGrossAmount,
      discount: totalDiscount,
      netAmount: totalNetAmount,
      tax: totalTax,
      grandTotal: totalGrandTotal,
      amountPaid: totalAmountPaid,
      balanceDue: totalBalanceDue
    },
    invoiceRows,
    productRows,
    customerRows,
    dailyRows,
    monthlyRows
  };
}

exports.salesSummary = async (req, res, next) => {
  try {
    const { from, to, customerId, productId } = req.query;
    res.json(await computeSalesSummary({ from, to, customerId, productId }));
  } catch (err) {
    next(err);
  }
};

async function computePurchaseSummary({ from, to, supplierId, productId } = {}) {
  const filter = { status: { $in: ['POSTED', 'PARTIALLY_PAID', 'PAID'] } };
  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = startOfDay(from);
    if (to) filter.date.$lte = endOfDay(to);
  }
  const supplierIds = parseIdList(supplierId);
  if (supplierIds) filter.supplier = { $in: supplierIds };
  const productIds = parseIdList(productId);
  if (productIds) filter['items.product'] = { $in: productIds };

  const bills = await Bill.find(filter)
    .populate('supplier', 'name code')
    .populate('journalEntry', 'entryNumber')
    .populate('items.product', 'name sku unit category type')
    .sort({ date: -1, createdAt: -1 });

  const productSet = productIds ? new Set(productIds.map(String)) : null;
  const billRows = [];
  const productMap = new Map();
  const supplierMap = new Map();
  const dayMap = new Map();
  const monthMap = new Map();

  let totalQty = 0;
  let totalGrossAmount = 0;
  let totalDiscount = 0;
  let totalNetAmount = 0;
  let totalTax = 0;
  let totalGrandTotal = 0;
  let totalAmountPaid = 0;
  let totalBalanceDue = 0;

  for (const bill of bills) {
    let billQty = 0;
    let billGross = 0;
    let billDiscount = 0;
    let billNet = 0;
    let billTax = 0;
    let billLineGrand = 0;
    const billLines = [];

    for (const item of bill.items) {
      const prod = item.product;
      const prodIdStr = prod?._id ? String(prod._id) : String(item.product || '');
      if (productSet && !productSet.has(prodIdStr)) continue;

      const qty = Number(item.quantity || 0);
      const unitCost = Number(item.unitCost || 0);
      const discountRate = Number(item.discountRate || 0);
      const taxRate = Number(item.taxRate || 0);

      const grossAmount = round2(qty * unitCost);
      const discount = round2((grossAmount * discountRate) / 100);
      const netAmount = round2(grossAmount - discount);
      const tax = round2((netAmount * taxRate) / 100);
      const lineTotal = round2(netAmount + tax);

      billQty = round2(billQty + qty);
      billGross = round2(billGross + grossAmount);
      billDiscount = round2(billDiscount + discount);
      billNet = round2(billNet + netAmount);
      billTax = round2(billTax + tax);
      billLineGrand = round2(billLineGrand + lineTotal);

      billLines.push({
        productId: prodIdStr,
        sku: prod?.sku || '—',
        productName: prod?.name || item.description || 'Unknown Item',
        category: prod?.category || '',
        unit: prod?.unit || 'pcs',
        quantity: qty,
        unitCost,
        discountRate,
        taxRate,
        grossAmount,
        discount,
        netAmount,
        tax,
        lineTotal
      });

      if (!productMap.has(prodIdStr)) {
        productMap.set(prodIdStr, {
          _id: prodIdStr,
          sku: prod?.sku || '—',
          productName: prod?.name || item.description || 'Unknown Item',
          category: prod?.category || '',
          unit: prod?.unit || 'pcs',
          type: prod?.type || 'STOCK',
          bills: new Set(),
          quantity: 0,
          grossAmount: 0,
          discount: 0,
          netAmount: 0,
          tax: 0,
          lineTotal: 0
        });
      }
      const pAgg = productMap.get(prodIdStr);
      pAgg.bills.add(String(bill._id));
      pAgg.quantity = round2(pAgg.quantity + qty);
      pAgg.grossAmount = round2(pAgg.grossAmount + grossAmount);
      pAgg.discount = round2(pAgg.discount + discount);
      pAgg.netAmount = round2(pAgg.netAmount + netAmount);
      pAgg.tax = round2(pAgg.tax + tax);
      pAgg.lineTotal = round2(pAgg.lineTotal + lineTotal);
    }

    if (billLines.length === 0) continue;

    const isFullBill = !productSet || billLines.length === bill.items.length;
    const docGrandTotal = isFullBill ? round2(bill.grandTotal || 0) : billLineGrand;
    const docPaid = isFullBill ? round2(bill.amountPaid || 0) : round2(Math.min(docGrandTotal, Number(bill.amountPaid || 0)));
    const docBalanceDue = round2(Math.max(0, docGrandTotal - docPaid));

    billRows.push({
      _id: bill._id,
      date: bill.date,
      dueDate: bill.dueDate,
      billNumber: bill.billNumber,
      docRef: bill.docRef || '',
      status: bill.status,
      supplierId: bill.supplier?._id || null,
      supplierCode: bill.supplier?.code || '—',
      supplierName: bill.supplier?.name || 'Unknown',
      jvId: bill.journalEntry?._id || null,
      jvNumber: bill.journalEntry?.entryNumber || '',
      itemCount: billLines.length,
      quantity: billQty,
      grossAmount: billGross,
      discount: billDiscount,
      netAmount: billNet,
      tax: billTax,
      roundOff: isFullBill ? round2(bill.roundOff || 0) : 0,
      grandTotal: docGrandTotal,
      amountPaid: docPaid,
      balanceDue: docBalanceDue,
      items: billLines
    });

    const suppIdStr = bill.supplier?._id ? String(bill.supplier._id) : 'unknown';
    if (!supplierMap.has(suppIdStr)) {
      supplierMap.set(suppIdStr, {
        _id: suppIdStr,
        supplierCode: bill.supplier?.code || '—',
        supplierName: bill.supplier?.name || 'Unknown',
        billCount: 0,
        quantity: 0,
        grossAmount: 0,
        discount: 0,
        netAmount: 0,
        tax: 0,
        grandTotal: 0,
        amountPaid: 0,
        balanceDue: 0
      });
    }
    const sAgg = supplierMap.get(suppIdStr);
    sAgg.billCount += 1;
    sAgg.quantity = round2(sAgg.quantity + billQty);
    sAgg.grossAmount = round2(sAgg.grossAmount + billGross);
    sAgg.discount = round2(sAgg.discount + billDiscount);
    sAgg.netAmount = round2(sAgg.netAmount + billNet);
    sAgg.tax = round2(sAgg.tax + billTax);
    sAgg.grandTotal = round2(sAgg.grandTotal + docGrandTotal);
    sAgg.amountPaid = round2(sAgg.amountPaid + docPaid);
    sAgg.balanceDue = round2(sAgg.balanceDue + docBalanceDue);

    const dayKey = formatDateKey(bill.date);
    if (!dayMap.has(dayKey)) {
      dayMap.set(dayKey, {
        _id: dayKey,
        date: dayKey,
        billCount: 0,
        quantity: 0,
        grossAmount: 0,
        discount: 0,
        netAmount: 0,
        tax: 0,
        grandTotal: 0,
        amountPaid: 0,
        balanceDue: 0
      });
    }
    const dAgg = dayMap.get(dayKey);
    dAgg.billCount += 1;
    dAgg.quantity = round2(dAgg.quantity + billQty);
    dAgg.grossAmount = round2(dAgg.grossAmount + billGross);
    dAgg.discount = round2(dAgg.discount + billDiscount);
    dAgg.netAmount = round2(dAgg.netAmount + billNet);
    dAgg.tax = round2(dAgg.tax + billTax);
    dAgg.grandTotal = round2(dAgg.grandTotal + docGrandTotal);
    dAgg.amountPaid = round2(dAgg.amountPaid + docPaid);
    dAgg.balanceDue = round2(dAgg.balanceDue + docBalanceDue);

    const monthKey = formatMonthKey(bill.date);
    if (!monthMap.has(monthKey)) {
      monthMap.set(monthKey, {
        _id: monthKey,
        month: monthKey,
        monthLabel: formatMonthLabel(monthKey),
        billCount: 0,
        quantity: 0,
        grossAmount: 0,
        discount: 0,
        netAmount: 0,
        tax: 0,
        grandTotal: 0,
        amountPaid: 0,
        balanceDue: 0
      });
    }
    const mAgg = monthMap.get(monthKey);
    mAgg.billCount += 1;
    mAgg.quantity = round2(mAgg.quantity + billQty);
    mAgg.grossAmount = round2(mAgg.grossAmount + billGross);
    mAgg.discount = round2(mAgg.discount + billDiscount);
    mAgg.netAmount = round2(mAgg.netAmount + billNet);
    mAgg.tax = round2(mAgg.tax + billTax);
    mAgg.grandTotal = round2(mAgg.grandTotal + docGrandTotal);
    mAgg.amountPaid = round2(mAgg.amountPaid + docPaid);
    mAgg.balanceDue = round2(mAgg.balanceDue + docBalanceDue);

    totalQty = round2(totalQty + billQty);
    totalGrossAmount = round2(totalGrossAmount + billGross);
    totalDiscount = round2(totalDiscount + billDiscount);
    totalNetAmount = round2(totalNetAmount + billNet);
    totalTax = round2(totalTax + billTax);
    totalGrandTotal = round2(totalGrandTotal + docGrandTotal);
    totalAmountPaid = round2(totalAmountPaid + docPaid);
    totalBalanceDue = round2(totalBalanceDue + docBalanceDue);
  }

  const productRows = Array.from(productMap.values())
    .map((p) => ({
      _id: p._id,
      sku: p.sku,
      productName: p.productName,
      category: p.category,
      unit: p.unit,
      type: p.type,
      billCount: p.bills.size,
      quantity: p.quantity,
      avgCost: p.quantity !== 0 ? round2(p.netAmount / p.quantity) : 0,
      grossAmount: p.grossAmount,
      discount: p.discount,
      netAmount: p.netAmount,
      tax: p.tax,
      lineTotal: p.lineTotal
    }))
    .sort((a, b) => b.netAmount - a.netAmount);

  const supplierRows = Array.from(supplierMap.values()).sort((a, b) => b.grandTotal - a.grandTotal);
  const dailyRows = Array.from(dayMap.values()).sort((a, b) => b.date.localeCompare(a.date));
  const monthlyRows = Array.from(monthMap.values()).sort((a, b) => b.month.localeCompare(a.month));

  return {
    summary: {
      billCount: billRows.length,
      productCount: productRows.length,
      supplierCount: supplierRows.length,
      quantity: totalQty,
      grossAmount: totalGrossAmount,
      discount: totalDiscount,
      netAmount: totalNetAmount,
      tax: totalTax,
      grandTotal: totalGrandTotal,
      amountPaid: totalAmountPaid,
      balanceDue: totalBalanceDue
    },
    billRows,
    productRows,
    supplierRows,
    dailyRows,
    monthlyRows
  };
}

exports.purchaseSummary = async (req, res, next) => {
  try {
    const { from, to, supplierId, productId } = req.query;
    res.json(await computePurchaseSummary({ from, to, supplierId, productId }));
  } catch (err) {
    next(err);
  }
};

async function computeBalanceSheet({ asOf } = {}) {
  const totals = await accountTotals({ to: asOf });
  const accounts = await Account.find({ type: { $in: ['ASSET', 'LIABILITY', 'EQUITY'] }, isActive: true }).sort({ code: 1 });

  // Net profit-to-date rolls into equity as "Retained Earnings (current period)"
  const plTotals = totals;
  const incomeExpenseAccounts = await Account.find({ type: { $in: ['INCOME', 'EXPENSE'] } });
  let netProfit = 0;
  for (const a of incomeExpenseAccounts) {
    const t = plTotals[a._id.toString()] || { debit: 0, credit: 0 };
    netProfit += a.type === 'INCOME' ? (t.credit - t.debit) : -(t.debit - t.credit);
  }

  const assets = [];
  const liabilities = [];
  const equity = [];
  let totalAssets = 0, totalLiabilities = 0, totalEquity = 0;

  for (const a of accounts) {
    const t = totals[a._id.toString()] || { debit: 0, credit: 0 };
    if (a.type === 'ASSET') {
      const amount = round2(t.debit - t.credit);
      if (amount !== 0) { assets.push({ code: a.code, name: a.name, amount }); totalAssets += amount; }
    } else if (a.type === 'LIABILITY') {
      const amount = round2(t.credit - t.debit);
      if (amount !== 0) { liabilities.push({ code: a.code, name: a.name, amount }); totalLiabilities += amount; }
    } else {
      const amount = round2(t.credit - t.debit);
      if (amount !== 0) { equity.push({ code: a.code, name: a.name, amount }); totalEquity += amount; }
    }
  }
  equity.push({ code: '3999', name: 'Retained Earnings (current period)', amount: round2(netProfit) });
  totalEquity += round2(netProfit);

  return {
    assets, liabilities, equity,
    totalAssets: round2(totalAssets),
    totalLiabilities: round2(totalLiabilities),
    totalEquity: round2(totalEquity),
    balanced: round2(totalAssets) === round2(totalLiabilities + totalEquity)
  };
}

exports.balanceSheet = async (req, res, next) => {
  try {
    const { asOf } = req.query;
    res.json(await computeBalanceSheet({ asOf }));
  } catch (err) {
    next(err);
  }
};

async function computeStockSummary({ asOf } = {}) {
  const products = await Product.find({ type: 'STOCK' }).populate('stockByWarehouse.warehouse', 'name code');

  // Value stock at the product's weighted-average cost — the same cost used
  // for COGS and the dashboard, so all three agree with the Inventory account.
  // (For a past "as of" date the quantity is historical but the cost is today's average.)
  const unitCostOf = (p) => p.costPrice || 0;

  let rows;
  if (asOf) {
    // Stock on hand is a running balance, not a period total — reconstruct
    // it as of a past date by replaying the StockMovement audit trail,
    // since the cached stockByWarehouse field only reflects the present.
    const cutoff = endOfDay(asOf);
    const movements = await StockMovement.aggregate([
      { $match: { date: { $lte: cutoff } } },
      {
        $group: {
          _id: { product: '$product', warehouse: '$warehouse' },
          qty: { $sum: { $cond: [{ $eq: ['$direction', 'IN'] }, '$quantity', { $multiply: ['$quantity', -1] }] } }
        }
      }
    ]);

    const warehouses = await Warehouse.find();
    const warehouseName = {};
    warehouses.forEach((w) => { warehouseName[w._id.toString()] = w.name; });

    const qtyByProduct = {};
    const qtyByProductWarehouse = {};
    for (const m of movements) {
      const productId = m._id.product.toString();
      const warehouseId = m._id.warehouse.toString();
      qtyByProduct[productId] = (qtyByProduct[productId] || 0) + m.qty;
      qtyByProductWarehouse[productId] = qtyByProductWarehouse[productId] || {};
      qtyByProductWarehouse[productId][warehouseId] = m.qty;
    }

    rows = products.map((p) => {
      const pid = p._id.toString();
      const totalQty = round2(qtyByProduct[pid] || 0);
      return {
        sku: p.sku,
        name: p.name,
        category: p.category || '',
        unit: p.unit,
        altUnit: p.altUnit || '',
        altUnitFactor: p.altUnitFactor || 0,
        totalQuantity: totalQty,
        unitCost: unitCostOf(p),
        stockValue: round2(totalQty * unitCostOf(p)),
        reorderLevel: p.reorderLevel,
        belowReorder: totalQty <= p.reorderLevel,
        byWarehouse: Object.entries(qtyByProductWarehouse[pid] || {}).map(([whId, qty]) => ({
          warehouseId: whId,
          warehouse: warehouseName[whId] || 'Unknown',
          quantity: round2(qty)
        }))
      };
    });
  } else {
    rows = products.map((p) => {
      const totalQty = p.stockByWarehouse.reduce((s, w) => s + w.quantity, 0);
      return {
        sku: p.sku,
        name: p.name,
        category: p.category || '',
        unit: p.unit,
        altUnit: p.altUnit || '',
        altUnitFactor: p.altUnitFactor || 0,
        totalQuantity: totalQty,
        unitCost: unitCostOf(p),
        stockValue: round2(totalQty * unitCostOf(p)),
        reorderLevel: p.reorderLevel,
        belowReorder: totalQty <= p.reorderLevel,
        byWarehouse: p.stockByWarehouse.map((w) => ({ warehouseId: String(w.warehouse?._id || w.warehouse), warehouse: w.warehouse?.name, quantity: w.quantity }))
      };
    });
  }

  const totalStockValue = round2(rows.reduce((s, r) => s + r.stockValue, 0));
  return { rows, totalStockValue, asOf: asOf || null };
}

exports.stockSummary = async (req, res, next) => {
  try {
    res.json(await computeStockSummary({ asOf: req.query.asOf }));
  } catch (err) {
    next(err);
  }
};

const MOVEMENT_TYPE_LABEL = {
  BILL: 'Purchase Bill',
  BILL_VOID: 'Bill Reversal',
  INVOICE: 'Sales Invoice',
  INVOICE_VOID: 'Invoice Reversal',
  CREDIT_NOTE: 'Sales Return',
  CREDIT_NOTE_VOID: 'Sales Return Reversal',
  DEBIT_NOTE: 'Purchase Return',
  DEBIT_NOTE_VOID: 'Purchase Return Reversal',
  ADJUSTMENT: 'Adjustment',
  OPENING_STOCK: 'Opening Stock',
  TRANSFER: 'Transfer',
  ASSEMBLY: 'Production',
  ASSEMBLY_VOID: 'Production Reversal'
};

/*
  Item Activity: every stock in/out per product for a period, with the
  quantity brought forward from before `from` and a running balance.
*/
async function buildItemActivity({ productId, warehouseId, from, to } = {}) {
  const productIds = parseIdList(productId);
  const productFilter = { type: 'STOCK', ...(productIds ? { _id: { $in: productIds } } : {}) };
  const products = await Product.find(productFilter).sort({ sku: 1 });

  const fromDate = startOfDay(from);
  const toDate = endOfDay(to);
  const match = { product: { $in: products.map((p) => p._id) } };
  if (warehouseId) match.warehouse = warehouseId;
  if (toDate) match.date = { $lte: toDate };

  const movements = await StockMovement.find(match).populate('warehouse', 'name code').sort({ date: 1, createdAt: 1 });

  // Resolve document numbers for the reference column.
  const idsOf = (types) => movements.filter((m) => types.includes(m.sourceType) && m.sourceId).map((m) => m.sourceId);
  const [bills, invoices, assemblies, creditNotes, debitNotes] = await Promise.all([
    Bill.find({ _id: { $in: idsOf(['BILL', 'BILL_VOID']) } }, 'billNumber'),
    Invoice.find({ _id: { $in: idsOf(['INVOICE', 'INVOICE_VOID']) } }, 'invoiceNumber'),
    Assembly.find({ _id: { $in: idsOf(['ASSEMBLY', 'ASSEMBLY_VOID']) } }, 'assemblyNumber'),
    CreditNote.find({ _id: { $in: idsOf(['CREDIT_NOTE', 'CREDIT_NOTE_VOID']) } }, 'creditNoteNumber'),
    DebitNote.find({ _id: { $in: idsOf(['DEBIT_NOTE', 'DEBIT_NOTE_VOID']) } }, 'debitNoteNumber')
  ]);
  const refById = {};
  bills.forEach((d) => { refById[String(d._id)] = d.billNumber; });
  invoices.forEach((d) => { refById[String(d._id)] = d.invoiceNumber; });
  assemblies.forEach((d) => { refById[String(d._id)] = d.assemblyNumber; });
  creditNotes.forEach((d) => { refById[String(d._id)] = d.creditNoteNumber; });
  debitNotes.forEach((d) => { refById[String(d._id)] = d.debitNoteNumber; });

  const byProduct = {};
  movements.forEach((m) => { (byProduct[String(m.product)] ||= []).push(m); });

  const result = [];
  for (const p of products) {
    const list = byProduct[String(p._id)] || [];
    let openingQty = 0;
    const inPeriod = [];
    for (const m of list) {
      const signed = m.direction === 'IN' ? m.quantity : -m.quantity;
      if (fromDate && m.date < fromDate) openingQty += signed;
      else inPeriod.push(m);
    }
    if (!inPeriod.length && round2(openingQty) === 0) continue;

    let balance = openingQty;
    let totalIn = 0;
    let totalOut = 0;
    const entries = inPeriod.map((m) => {
      const inQty = m.direction === 'IN' ? m.quantity : 0;
      const outQty = m.direction === 'OUT' ? m.quantity : 0;
      totalIn += inQty;
      totalOut += outQty;
      balance += inQty - outQty;
      return {
        date: m.date,
        type: MOVEMENT_TYPE_LABEL[m.sourceType] || m.sourceType,
        ref: (m.sourceId && refById[String(m.sourceId)]) || '',
        warehouse: m.warehouse?.name || '',
        note: m.note || '',
        inQty: round2(inQty),
        outQty: round2(outQty),
        unitCost: round2(m.unitCost || 0),
        balance: round2(balance)
      };
    });

    result.push({
      product: { _id: p._id, sku: p.sku, name: p.name, unit: p.unit },
      openingQty: round2(openingQty),
      totalIn: round2(totalIn),
      totalOut: round2(totalOut),
      closingQty: round2(balance),
      entries
    });
  }
  return result;
}

exports.itemActivity = async (req, res, next) => {
  try {
    const { productId, warehouseId, from, to } = req.query;
    res.json(await buildItemActivity({ productId, warehouseId, from, to }));
  } catch (err) {
    next(err);
  }
};

async function buildCustomerLedger({ customerId, from, to } = {}) {
  const customerIds = parseIdList(customerId);
  const customers = customerIds ? await Customer.find({ _id: { $in: customerIds } }).sort({ name: 1 }) : await Customer.find().sort({ name: 1 });

  const rows = [];
  for (const customer of customers) {
    const parseDate = (value) => {
      if (!value) return null;
      const [year, month, day] = value.split('-').map(Number);
      return new Date(year, month - 1, day);
    };

    const fromDate = parseDate(from);
    const toDate = parseDate(to);
    if (toDate) toDate.setHours(23, 59, 59, 999);

    // Everything up to `to` is loaded: entries before `from` feed the opening balance below.
    const invoices = await Invoice.find({
      customer: customer._id,
      status: { $nin: ['DRAFT', 'VOID'] },
      ...(toDate ? { date: { $lte: toDate } } : {})
    }).populate('journalEntry', 'entryNumber').sort({ date: 1 });

    const receipts = await Receipt.find({
      customer: customer._id,
      ...(toDate ? { date: { $lte: toDate } } : {})
    }).populate('journalEntry', 'entryNumber').sort({ date: 1 });

    const creditNotes = await CreditNote.find({
      customer: customer._id,
      status: { $nin: ['DRAFT', 'POSTING', 'VOID'] },
      ...(toDate ? { date: { $lte: toDate } } : {})
    }).populate('journalEntry', 'entryNumber').sort({ date: 1 });

    const customerInvoiceIds = invoices.map((i) => i._id);
    const customerInvoiceIdSet = new Set(customerInvoiceIds.map(String));
    const projectOffsets = customerInvoiceIds.length
      ? await ProjectSettlement.find({
          status: 'POSTED',
          maalSettledDirectlyInJv: true,
          $or: [
            { maalInvoice: { $in: customerInvoiceIds } },
            { maalInvoices: { $in: customerInvoiceIds } },
            { 'maalAllocations.invoice': { $in: customerInvoiceIds } }
          ],
          ...(toDate ? { date: { $lte: toDate } } : {})
        }).populate('journalEntry', 'entryNumber').sort({ date: 1 })
      : [];

    const projectOffsetEntries = [];
    for (const p of projectOffsets) {
      let settledForCustomer = 0;
      if (p.maalAllocations && p.maalAllocations.length > 0) {
        for (const alloc of p.maalAllocations) {
          if (alloc.invoice && customerInvoiceIdSet.has(String(alloc.invoice))) {
            settledForCustomer = round2(settledForCustomer + Number(alloc.settledAmount || 0));
          }
        }
      } else if (p.maalInvoice && customerInvoiceIdSet.has(String(p.maalInvoice))) {
        settledForCustomer = round2(Number(p.maalSettledByProject || 0));
      }
      if (settledForCustomer > 0) {
        projectOffsetEntries.push({
          date: p.date,
          type: 'Project Offset',
          ref: p.projectNumber,
          jvId: p.journalEntry?._id || null,
          jvNumber: p.journalEntry?.entryNumber || '',
          debit: 0,
          credit: settledForCustomer
        });
      }
    }

    const allEntries = [
      ...invoices.map((i) => ({ date: i.date, type: 'Invoice', ref: i.invoiceNumber, jvId: i.journalEntry?._id || null, jvNumber: i.journalEntry?.entryNumber || '', debit: i.grandTotal, credit: 0 })),
      ...creditNotes.map((cn) => ({
        date: cn.date,
        type: cn.returnStock ? 'Sales Return' : 'Credit Note',
        ref: cn.creditNoteNumber,
        jvId: cn.journalEntry?._id || null,
        jvNumber: cn.journalEntry?.entryNumber || '',
        debit: 0,
        credit: cn.grandTotal
      })),
      ...receipts.flatMap((r) => {
        const jv = { jvId: r.journalEntry?._id || null, jvNumber: r.journalEntry?.entryNumber || '' };
        const discount = round2((r.allocations || []).reduce((s, a) => s + (a.discount || 0), 0));
        return [
          { date: r.date, type: 'Receipt', ref: r.receiptNumber, ...jv, debit: 0, credit: r.amount },
          ...(discount > 0 ? [{ date: r.date, type: 'Discount', ref: r.receiptNumber, ...jv, debit: 0, credit: discount }] : [])
        ];
      }),
      ...projectOffsetEntries
    ].sort((a, b) => new Date(a.date) - new Date(b.date));

    let openingBalance = customer.openingBalance || 0;
    let entries = allEntries;

    if (fromDate) {
      const beforeFrom = entries.filter((e) => new Date(e.date) < fromDate);
      openingBalance += beforeFrom.reduce((sum, e) => sum + e.debit - e.credit, 0);
      entries = entries.filter((e) => new Date(e.date) >= fromDate);
    }

    if (toDate) {
      entries = entries.filter((e) => new Date(e.date) <= toDate);
    }

    let balance = openingBalance;
    const ledgerEntries = entries.map((e) => {
      balance += e.debit - e.credit;
      return {
        date: e.date,
        type: e.type,
        ref: e.ref,
        jvId: e.jvId,
        jvNumber: e.jvNumber,
        debit: round2(e.debit),
        credit: round2(e.credit),
        balance: round2(balance)
      };
    });

    if (ledgerEntries.length === 0 && openingBalance === 0) continue;

    rows.push({
      customer: { _id: customer._id, name: customer.name, code: customer.code },
      openingBalance: round2(openingBalance),
      entries: ledgerEntries,
      closingBalance: round2(balance)
    });
  }

  return rows;
}

async function buildSupplierLedger({ supplierId, from, to } = {}) {
  const supplierIds = parseIdList(supplierId);
  const suppliers = supplierIds ? await Supplier.find({ _id: { $in: supplierIds } }).sort({ name: 1 }) : await Supplier.find().sort({ name: 1 });

  const rows = [];
  for (const supplier of suppliers) {
    const parseDate = (value) => {
      if (!value) return null;
      const [year, month, day] = value.split('-').map(Number);
      return new Date(year, month - 1, day);
    };

    const fromDate = parseDate(from);
    const toDate = parseDate(to);
    if (toDate) toDate.setHours(23, 59, 59, 999);

    // Everything up to `to` is loaded: entries before `from` feed the opening balance below.
    const bills = await Bill.find({
      supplier: supplier._id,
      status: { $nin: ['DRAFT', 'VOID'] },
      ...(toDate ? { date: { $lte: toDate } } : {})
    }).populate('journalEntry', 'entryNumber').sort({ date: 1 });

    const payments = await Payment.find({
      supplier: supplier._id,
      ...(toDate ? { date: { $lte: toDate } } : {})
    }).populate('journalEntry', 'entryNumber').sort({ date: 1 });

    const debitNotes = await DebitNote.find({
      supplier: supplier._id,
      status: { $nin: ['DRAFT', 'POSTING', 'VOID'] },
      ...(toDate ? { date: { $lte: toDate } } : {})
    }).populate('journalEntry', 'entryNumber').sort({ date: 1 });

    const allEntries = [
      ...bills.map((b) => ({ date: b.date, type: 'Bill', ref: b.billNumber, jvId: b.journalEntry?._id || null, jvNumber: b.journalEntry?.entryNumber || '', debit: 0, credit: b.grandTotal })),
      ...debitNotes.map((dn) => ({
        date: dn.date,
        type: dn.returnStock ? 'Purchase Return' : 'Debit Note',
        ref: dn.debitNoteNumber,
        jvId: dn.journalEntry?._id || null,
        jvNumber: dn.journalEntry?.entryNumber || '',
        debit: dn.grandTotal,
        credit: 0
      })),
      ...payments.flatMap((p) => {
        const jv = { jvId: p.journalEntry?._id || null, jvNumber: p.journalEntry?.entryNumber || '' };
        const discount = round2((p.allocations || []).reduce((s, a) => s + (a.discount || 0), 0));
        return [
          { date: p.date, type: 'Payment', ref: p.paymentNumber, ...jv, debit: p.amount, credit: 0 },
          ...(discount > 0 ? [{ date: p.date, type: 'Discount', ref: p.paymentNumber, ...jv, debit: discount, credit: 0 }] : [])
        ];
      })
    ].sort((a, b) => new Date(a.date) - new Date(b.date));

    let openingBalance = supplier.openingBalance || 0;
    let entries = allEntries;

    if (fromDate) {
      const beforeFrom = entries.filter((e) => new Date(e.date) < fromDate);
      openingBalance += beforeFrom.reduce((sum, e) => sum + e.credit - e.debit, 0);
      entries = entries.filter((e) => new Date(e.date) >= fromDate);
    }

    if (toDate) {
      entries = entries.filter((e) => new Date(e.date) <= toDate);
    }

    let balance = openingBalance;
    const ledgerEntries = entries.map((e) => {
      balance += e.credit - e.debit;
      return {
        date: e.date,
        type: e.type,
        ref: e.ref,
        jvId: e.jvId,
        jvNumber: e.jvNumber,
        debit: round2(e.debit),
        credit: round2(e.credit),
        balance: round2(balance)
      };
    });

    if (ledgerEntries.length === 0 && openingBalance === 0) continue;

    rows.push({
      supplier: { _id: supplier._id, name: supplier.name, code: supplier.code },
      openingBalance: round2(openingBalance),
      entries: ledgerEntries,
      closingBalance: round2(balance)
    });
  }

  return rows;
}

exports.salesJournal = async (req, res, next) => {
  try {
    const { from, to, customerId } = req.query;
    const filter = {};
    if (from || to) {
      filter.date = {};
      if (from) filter.date.$gte = startOfDay(from);
      if (to) filter.date.$lte = endOfDay(to);
    }
    const customerIds = parseIdList(customerId);
    if (customerIds) filter.customer = { $in: customerIds };

    const [invoices, receipts, creditNotes] = await Promise.all([
      // Drafts were never posted and voids are reversed, so neither is in the books.
      Invoice.find({ ...filter, status: { $nin: ['DRAFT', 'VOID'] } }).populate('customer', 'name code').populate('journalEntry', 'entryNumber').sort({ date: -1 }),
      Receipt.find(filter).populate('customer', 'name code').populate('journalEntry', 'entryNumber').sort({ date: -1 }),
      CreditNote.find({ ...filter, status: { $nin: ['DRAFT', 'POSTING', 'VOID'] } }).populate('customer', 'name code').populate('journalEntry', 'entryNumber').sort({ date: -1 })
    ]);

    const rows = [
      ...invoices.map((i) => ({
        _id: i._id,
        date: i.date,
        type: 'Invoice',
        reference: i.invoiceNumber,
        jvId: i.journalEntry?._id || null, jvNumber: i.journalEntry?.entryNumber || '',
        customer: i.customer?.name || 'Unknown',
        description: i.notes || '',
        debit: round2(i.grandTotal || 0),
        credit: 0,
        status: i.status
      })),
      ...creditNotes.map((cn) => ({
        _id: cn._id,
        date: cn.date,
        type: cn.returnStock ? 'Sales Return' : 'Credit Note',
        reference: cn.creditNoteNumber,
        jvId: cn.journalEntry?._id || null,
        jvNumber: cn.journalEntry?.entryNumber || '',
        customer: cn.customer?.name || 'Unknown',
        description: cn.reason || cn.notes || '',
        debit: 0,
        credit: round2(cn.grandTotal || 0),
        status: cn.status
      })),
      ...receipts.flatMap((r) => {
        const row = {
          _id: r._id,
          date: r.date,
          type: 'Receipt',
          reference: r.receiptNumber,
          jvId: r.journalEntry?._id || null, jvNumber: r.journalEntry?.entryNumber || '',
          customer: r.customer?.name || 'Unknown',
          description: r.notes || '',
          debit: 0,
          credit: round2(r.amount || 0),
          status: r.status || 'POSTED'
        };
        const discount = round2((r.allocations || []).reduce((s, a) => s + (a.discount || 0), 0));
        return discount > 0
          ? [row, { ...row, _id: `${r._id}-discount`, type: 'Discount', description: 'Settlement discount', credit: discount }]
          : [row];
      })
    ].sort((a, b) => new Date(b.date) - new Date(a.date));

    let totalDebit = 0, totalCredit = 0;
    rows.forEach((r) => { totalDebit += r.debit; totalCredit += r.credit; });
    res.json({ rows, totalDebit: round2(totalDebit), totalCredit: round2(totalCredit) });
  } catch (err) {
    next(err);
  }
};

exports.purchaseJournal = async (req, res, next) => {
  try {
    const { from, to, supplierId } = req.query;
    const filter = {};
    if (from || to) {
      filter.date = {};
      if (from) filter.date.$gte = startOfDay(from);
      if (to) filter.date.$lte = endOfDay(to);
    }
    const supplierIds = parseIdList(supplierId);
    if (supplierIds) filter.supplier = { $in: supplierIds };

    const [bills, payments, debitNotes] = await Promise.all([
      // Drafts were never posted and voids are reversed, so neither is in the books.
      Bill.find({ ...filter, status: { $nin: ['DRAFT', 'VOID'] } }).populate('supplier', 'name code').populate('journalEntry', 'entryNumber').sort({ date: -1 }),
      Payment.find(filter).populate('supplier', 'name code').populate('journalEntry', 'entryNumber').sort({ date: -1 }),
      DebitNote.find({ ...filter, status: { $nin: ['DRAFT', 'POSTING', 'VOID'] } }).populate('supplier', 'name code').populate('journalEntry', 'entryNumber').sort({ date: -1 })
    ]);

    const rows = [
      ...bills.map((b) => ({
        _id: b._id,
        date: b.date,
        type: 'Bill',
        reference: b.billNumber,
        jvId: b.journalEntry?._id || null, jvNumber: b.journalEntry?.entryNumber || '',
        supplier: b.supplier?.name || 'Unknown',
        description: b.notes || '',
        debit: 0,
        credit: round2(b.grandTotal || 0),
        status: b.status
      })),
      ...debitNotes.map((dn) => ({
        _id: dn._id,
        date: dn.date,
        type: dn.returnStock ? 'Purchase Return' : 'Debit Note',
        reference: dn.debitNoteNumber,
        jvId: dn.journalEntry?._id || null,
        jvNumber: dn.journalEntry?.entryNumber || '',
        supplier: dn.supplier?.name || 'Unknown',
        description: dn.reason || dn.notes || '',
        debit: round2(dn.grandTotal || 0),
        credit: 0,
        status: dn.status
      })),
      ...payments.flatMap((p) => {
        const row = {
          _id: p._id,
          date: p.date,
          type: 'Payment',
          reference: p.paymentNumber,
          jvId: p.journalEntry?._id || null, jvNumber: p.journalEntry?.entryNumber || '',
          supplier: p.supplier?.name || 'Unknown',
          description: p.notes || '',
          debit: round2(p.amount || 0),
          credit: 0,
          status: p.status || 'POSTED'
        };
        const discount = round2((p.allocations || []).reduce((s, a) => s + (a.discount || 0), 0));
        return discount > 0
          ? [row, { ...row, _id: `${p._id}-discount`, type: 'Discount', description: 'Settlement discount', debit: discount }]
          : [row];
      })
    ].sort((a, b) => new Date(b.date) - new Date(a.date));

    let totalDebit = 0, totalCredit = 0;
    rows.forEach((r) => { totalDebit += r.debit; totalCredit += r.credit; });
    res.json({ rows, totalDebit: round2(totalDebit), totalCredit: round2(totalCredit) });
  } catch (err) {
    next(err);
  }
};

exports.bankActivity = async (req, res, next) => {
  try {
    const { from, to, bankId } = req.query;

    const bankFilter = {};
    const bankIds = parseIdList(bankId);
    if (bankIds) {
      bankFilter._id = { $in: bankIds };
    }

    const [selectedBanks, allBanks, receipts, payments] = await Promise.all([
      BankAccount.find(bankFilter).populate('account', 'code name'),
      BankAccount.find().populate('account', 'code name'),
      Receipt.find().populate('customer', 'name code'),
      Payment.find().populate('supplier', 'name code')
    ]);

    const bankByGlId = new Map();
    for (const b of allBanks) {
      if (b.account) bankByGlId.set(String(b.account._id || b.account), b);
    }

    const selectedGlIds = selectedBanks
      .map((b) => (b.account ? String(b.account._id || b.account) : null))
      .filter(Boolean);

    if (selectedGlIds.length === 0) {
      return res.json([]);
    }

    const selectedGlSet = new Set(selectedGlIds);

    const receiptByNumber = new Map();
    for (const r of receipts) {
      if (r.receiptNumber) receiptByNumber.set(r.receiptNumber, r);
    }
    const paymentByNumber = new Map();
    for (const p of payments) {
      if (p.paymentNumber) paymentByNumber.set(p.paymentNumber, p);
    }

    // Compute opening balance before `from` for each selected bank GL account
    const openingByGlId = new Map();
    if (from) {
      const priorEntries = await JournalEntry.find({
        'lines.account': { $in: selectedGlIds },
        isReversed: { $ne: true },
        reversalOf: null,
        date: { $lt: startOfDay(from) }
      });
      for (const e of priorEntries) {
        for (const l of e.lines) {
          const k = String(l.account);
          if (selectedGlSet.has(k)) {
            openingByGlId.set(k, round2((openingByGlId.get(k) || 0) + (l.debit || 0) - (l.credit || 0)));
          }
        }
      }
    }

    // Fetch all live (non-reversed, non-reversal) journal entries touching any selected bank/cash GL account
    const jvFilter = {
      'lines.account': { $in: selectedGlIds },
      isReversed: { $ne: true },
      reversalOf: null
    };
    if (from || to) {
      jvFilter.date = {};
      if (from) jvFilter.date.$gte = startOfDay(from);
      if (to) jvFilter.date.$lte = endOfDay(to);
    }

    const entries = await JournalEntry.find(jvFilter)
      .populate('lines.account', 'code name type subType')
      .sort({ date: 1, createdAt: 1, _id: 1 });

    const entriesByGlId = new Map();
    for (const glId of selectedGlIds) {
      entriesByGlId.set(glId, []);
    }

    for (const entry of entries) {
      const bankLines = entry.lines.filter((l) => l.account && selectedGlSet.has(String(l.account._id)));
      const allBankLinesInEntry = entry.lines.filter((l) => l.account && bankByGlId.has(String(l.account._id)));
      const nonBankLines = entry.lines.filter((l) => l.account && !bankByGlId.has(String(l.account._id)));
      const isInterBankTransfer =
        entry.sourceType === 'BANK_TRANSFER' ||
        (allBankLinesInEntry.length >= 2 && nonBankLines.length === 0);

      for (const line of bankLines) {
        const glId = String(line.account._id);
        const bankDoc = bankByGlId.get(glId);
        const bankName = bankDoc?.name || line.account.name || 'Unknown';
        const debit = round2(line.debit || 0);
        const credit = round2(line.credit || 0);
        if (debit === 0 && credit === 0) continue;

        const isInflow = debit > 0;
        const amount = isInflow ? debit : credit;

        let type = isInflow ? 'DEPOSIT' : 'WITHDRAWAL';
        if (isInterBankTransfer) {
          type = 'TRANSFER';
        }

        // Build contra / party details
        const otherLines = entry.lines.filter((l) => l !== line && l.account);
        let contraDetails = otherLines
          .map((l) => {
            const otherGlId = String(l.account._id);
            const otherBank = bankByGlId.get(otherGlId);
            if (otherBank) {
              return isInflow ? `From: ${otherBank.name}` : `To: ${otherBank.name}`;
            }
            return `${l.account.code} — ${l.account.name}`;
          })
          .join(', ');

        let description = line.memo || entry.narration || '';

        if (entry.sourceType === 'RECEIPT' && receiptByNumber.has(entry.reference)) {
          const rcpt = receiptByNumber.get(entry.reference);
          const custName = rcpt.customer?.name || '';
          if (custName) {
            contraDetails = `${custName}${contraDetails ? ` (${contraDetails})` : ''}`;
            if (description === 'Receipt from customer' || description === `Receipt ${entry.reference}`) {
              description = `Customer Receipt — ${custName}${rcpt.notes ? ` (${rcpt.notes})` : ''}`;
            }
          }
        } else if (entry.sourceType === 'PAYMENT' && paymentByNumber.has(entry.reference)) {
          const pmt = paymentByNumber.get(entry.reference);
          const suppName = pmt.supplier?.name || '';
          if (suppName) {
            contraDetails = `${suppName}${contraDetails ? ` (${contraDetails})` : ''}`;
            if (description === 'Payment to supplier' || description === `Payment ${entry.reference}`) {
              description = `Supplier Payment — ${suppName}${pmt.notes ? ` (${pmt.notes})` : ''}`;
            }
          }
        }

        entriesByGlId.get(glId).push({
          _id: `${entry._id}_${line._id || glId}`,
          date: entry.date,
          bankAccount: bankName,
          bankAccountId: bankDoc?._id || null,
          type,
          direction: isInflow ? 'IN' : 'OUT',
          debit,
          credit,
          amount,
          reference: entry.reference || entry.entryNumber || '',
          jvId: entry._id,
          jvNumber: entry.entryNumber || '',
          sourceType: entry.sourceType || 'MANUAL',
          description,
          contraDetails: contraDetails || '—'
        });
      }
    }

    // Build per-bank sections with openingBalance, running balance on each row, totalIn, totalOut, and closingBalance
    const sections = selectedBanks.map((bankDoc) => {
      const glId = bankDoc.account ? String(bankDoc.account._id || bankDoc.account) : '';
      const openingBalance = round2(openingByGlId.get(glId) || 0);
      let running = openingBalance;
      let totalIn = 0;
      let totalOut = 0;
      const bankEntries = (entriesByGlId.get(glId) || []).map((row) => {
        running = round2(running + (row.debit || 0) - (row.credit || 0));
        totalIn = round2(totalIn + (row.debit || 0));
        totalOut = round2(totalOut + (row.credit || 0));
        return { ...row, balance: running };
      });
      return {
        bank: {
          _id: bankDoc._id,
          name: bankDoc.name,
          bankName: bankDoc.bankName || '',
          accountNumber: bankDoc.accountNumber || '',
          type: bankDoc.type || 'BANK',
          glCode: bankDoc.account?.code || ''
        },
        openingBalance,
        totalIn,
        totalOut,
        closingBalance: running,
        entries: bankEntries
      };
    });

    res.json(sections);
  } catch (err) {
    next(err);
  }
};

exports.generalLedger = async (req, res, next) => {
  try {
    const { from, to, accountId } = req.query;
    // Bank/cash accounts already appear in the Chart of Accounts (they're
    // auto-linked to their own GL account on creation), so one multi-select
    // "Account" filter covers both — there's no separate bankId param anymore.
    const accountIds = parseIdList(accountId);

    const filter = {};
    if (from || to) {
      filter.date = {};
      if (from) filter.date.$gte = startOfDay(from);
      if (to) filter.date.$lte = endOfDay(to);
    }

    const accounts = accountIds ? await Account.find({ _id: { $in: accountIds } }) : await Account.find({ isActive: true }).sort({ code: 1 });
    // Ascending — the running balance below must accumulate oldest-first.
    const allEntries = await JournalEntry.find(filter).sort({ date: 1 });
    const openingBalances = await openingBalancesByAccount(from);

    const rows = [];
    for (const account of accounts) {
      const accountLines = [];
      for (const entry of allEntries) {
        const matchingLines = entry.lines.filter((l) => l.account.toString() === account._id.toString());
        if (matchingLines.length > 0) {
          for (const line of matchingLines) {
            accountLines.push({
              date: entry.date,
              jvId: entry._id,
              jvNumber: entry.entryNumber,
              reference: entry.reference || entry._id.toString().slice(0, 8),
              description: (matchingLines.length > 1 && line.memo) ? line.memo : (entry.narration || ''),
              debit: line.debit,
              credit: line.credit
            });
          }
        }
      }

      const isCreditNormal = account.normalBalance === 'credit' || ['INCOME', 'LIABILITY', 'EQUITY'].includes(account.type);
      const sign = isCreditNormal ? -1 : 1;
      const openingBalance = round2((openingBalances[account._id.toString()] || 0) * sign);
      if (accountLines.length > 0 || openingBalance !== 0) {
        let balance = openingBalance;
        const entries = accountLines.map((l) => {
          balance += (l.debit - l.credit) * sign;
          return { ...l, balance: round2(balance) };
        });

        let totalDebit = 0, totalCredit = 0;
        entries.forEach((e) => { totalDebit += e.debit; totalCredit += e.credit; });

        rows.push({
          account: { _id: account._id, code: account.code, name: account.name, type: account.type, normalBalance: isCreditNormal ? 'credit' : 'debit' },
          openingBalance,
          entries,
          totalDebit: round2(totalDebit),
          totalCredit: round2(totalCredit),
          closingBalance: round2(balance)
        });
      }
    }

    res.json(rows);
  } catch (err) {
    next(err);
  }
};

async function computePendingOrders({ from, to, customerId } = {}) {
  const filter = { status: { $in: ['OPEN', 'PARTIALLY_INVOICED'] } };
  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = startOfDay(from);
    if (to) filter.date.$lte = endOfDay(to);
  }
  const customerIds = parseIdList(customerId);
  if (customerIds) filter.customer = { $in: customerIds };

  const orders = await Order.find(filter)
    .populate('customer', 'name code')
    .sort({ date: -1 });

  return orders.map((order) => ({
    _id: order._id,
    orderNumber: order.orderNumber,
    customer: order.customer?.name || 'Unknown customer',
    customerCode: order.customer?.code || '',
    date: order.date,
    dueDate: order.dueDate,
    status: order.status,
    grandTotal: round2(order.grandTotal || 0),
    amountInvoiced: round2(order.amountInvoiced || 0),
    balanceDue: round2(Math.max(0, (order.grandTotal || 0) - (order.amountInvoiced || 0)))
  }));
}

async function computePendingPurchaseOrders({ from, to, supplierId } = {}) {
  const filter = { status: { $in: ['OPEN', 'PARTIALLY_BILLED'] } };
  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = startOfDay(from);
    if (to) filter.date.$lte = endOfDay(to);
  }
  const supplierIds = parseIdList(supplierId);
  if (supplierIds) filter.supplier = { $in: supplierIds };

  const purchaseOrders = await PurchaseOrder.find(filter)
    .populate('supplier', 'name code')
    .sort({ date: -1 });

  return purchaseOrders.map((po) => ({
    _id: po._id,
    poNumber: po.poNumber,
    supplier: po.supplier?.name || 'Unknown supplier',
    supplierCode: po.supplier?.code || '',
    date: po.date,
    dueDate: po.dueDate,
    status: po.status,
    grandTotal: round2(po.grandTotal || 0),
    amountBilled: round2(po.amountBilled || 0),
    balanceDue: round2(Math.max(0, (po.grandTotal || 0) - (po.amountBilled || 0)))
  }));
}

exports.pendingPurchaseOrders = async (req, res, next) => {
  try {
    const { from, to, supplierId } = req.query;
    res.json(await computePendingPurchaseOrders({ from, to, supplierId }));
  } catch (err) {
    next(err);
  }
};

exports.pendingOrders = async (req, res, next) => {
  try {
    const { from, to, customerId } = req.query;
    res.json(await computePendingOrders({ from, to, customerId }));
  } catch (err) {
    next(err);
  }
};

exports.customerLedger = async (req, res, next) => {
  try {
    const { customerId, from, to } = req.query;
    res.json(await buildCustomerLedger({ customerId, from, to }));
  } catch (err) {
    next(err);
  }
};

exports.supplierLedger = async (req, res, next) => {
  try {
    const { supplierId, from, to } = req.query;
    res.json(await buildSupplierLedger({ supplierId, from, to }));
  } catch (err) {
    next(err);
  }
};

function agingBucket(daysOverdue) {
  if (daysOverdue === 0) return 'Current';
  if (daysOverdue <= 30) return '1-30';
  if (daysOverdue <= 60) return '31-60';
  if (daysOverdue <= 90) return '61-90';
  return '90+';
}

/*
  "As on date" aging means reconstructing the balance as it stood on that
  date — not today's amountPaid. Payments/receipts dated after the cutoff
  don't count yet, so an invoice/bill can show as outstanding here even
  though it's fully paid today.
*/
async function computeAgedReceivables({ asOf, customerId } = {}) {
  const cutoff = asOf ? endOfDay(asOf) : new Date();

  const customerIds = parseIdList(customerId);
  const invoices = await Invoice.find({
    status: { $in: ['POSTED', 'PARTIALLY_PAID', 'PAID'] },
    date: { $lte: cutoff },
    ...(customerIds ? { customer: { $in: customerIds } } : {})
  }).populate('customer', 'name code');

  const invoiceIds = invoices.map((i) => i._id);
  const invoiceIdSet = new Set(invoiceIds.map(String));
  const [receipts, creditNotes] = await Promise.all([
    Receipt.find({ 'allocations.invoice': { $in: invoiceIds }, date: { $lte: cutoff } }),
    CreditNote.find({
      status: { $in: ['POSTED', 'PARTIALLY_APPLIED', 'APPLIED'] },
      date: { $lte: cutoff },
      ...(customerIds ? { customer: { $in: customerIds } } : {})
    }).populate('customer', 'name code')
  ]);
  const paidByInvoice = {};
  for (const r of receipts) {
    for (const a of r.allocations) {
      const key = a.invoice.toString();
      paidByInvoice[key] = (paidByInvoice[key] || 0) + a.amount + (a.discount || 0);
    }
  }
  const unappliedCreditRows = [];
  for (const cn of creditNotes) {
    let appliedBeforeCutoff = 0;
    for (const a of cn.allocations || []) {
      const key = a.invoice.toString();
      if (invoiceIdSet.has(key)) {
        paidByInvoice[key] = (paidByInvoice[key] || 0) + Number(a.amount || 0);
        appliedBeforeCutoff += Number(a.amount || 0);
      }
    }
    const unapplied = round2(cn.grandTotal - appliedBeforeCutoff);
    if (unapplied > 0) {
      unappliedCreditRows.push({
        customer: cn.customer?.name,
        invoiceNumber: `${cn.creditNoteNumber} (Credit)`,
        dueDate: cn.date,
        balanceDue: -unapplied,
        daysOverdue: 0,
        bucket: 'Unapplied Credit'
      });
    }
  }

  // Also include Maal invoices settled directly by Outsource Project Deals (e.g. INV-000020 deducted from Fabricator Quotation)
  if (invoiceIds.length > 0) {
    const projectSettlements = await ProjectSettlement.find({
      status: 'POSTED',
      maalSettledDirectlyInJv: true,
      $or: [
        { maalInvoice: { $in: invoiceIds } },
        { maalInvoices: { $in: invoiceIds } },
        { 'maalAllocations.invoice': { $in: invoiceIds } }
      ],
      date: { $lte: cutoff }
    });
    for (const p of projectSettlements) {
      if (p.maalAllocations && p.maalAllocations.length > 0) {
        for (const alloc of p.maalAllocations) {
          if (alloc.invoice && (alloc.settledAmount || 0) > 0) {
            const key = alloc.invoice.toString();
            paidByInvoice[key] = (paidByInvoice[key] || 0) + Number(alloc.settledAmount || 0);
          }
        }
      } else if (p.maalInvoice && (p.maalSettledByProject || 0) > 0) {
        const key = p.maalInvoice.toString();
        paidByInvoice[key] = (paidByInvoice[key] || 0) + Number(p.maalSettledByProject || 0);
      }
    }
  }

  const rows = invoices
    .map((i) => {
      const balanceDue = round2(i.grandTotal - (paidByInvoice[i._id.toString()] || 0));
      if (balanceDue <= 0) return null;
      const daysOverdue = i.dueDate ? Math.max(0, Math.floor((cutoff - new Date(i.dueDate).getTime()) / 86400000)) : 0;
      return {
        customer: i.customer?.name,
        invoiceNumber: i.invoiceNumber,
        dueDate: i.dueDate,
        balanceDue,
        daysOverdue,
        bucket: agingBucket(daysOverdue)
      };
    })
    .filter(Boolean)
    .concat(unappliedCreditRows);

  return { rows, asOf: asOf || null };
}

exports.agedReceivables = async (req, res, next) => {
  try {
    res.json(await computeAgedReceivables({ asOf: req.query.asOf, customerId: req.query.customerId }));
  } catch (err) {
    next(err);
  }
};

async function computeAgedPayables({ asOf, supplierId } = {}) {
  const cutoff = asOf ? endOfDay(asOf) : new Date();

  const supplierIds = parseIdList(supplierId);
  const bills = await Bill.find({
    status: { $in: ['POSTED', 'PARTIALLY_PAID', 'PAID'] },
    date: { $lte: cutoff },
    ...(supplierIds ? { supplier: { $in: supplierIds } } : {})
  }).populate('supplier', 'name code');

  const billIds = bills.map((b) => b._id);
  const billIdSet = new Set(billIds.map(String));
  const [payments, debitNotes] = await Promise.all([
    Payment.find({ 'allocations.bill': { $in: billIds }, date: { $lte: cutoff } }),
    DebitNote.find({
      status: { $in: ['POSTED', 'PARTIALLY_APPLIED', 'APPLIED'] },
      date: { $lte: cutoff },
      ...(supplierIds ? { supplier: { $in: supplierIds } } : {})
    }).populate('supplier', 'name code')
  ]);
  const paidByBill = {};
  for (const p of payments) {
    for (const a of p.allocations) {
      const key = a.bill.toString();
      paidByBill[key] = (paidByBill[key] || 0) + a.amount + (a.discount || 0);
    }
  }
  const unappliedDebitRows = [];
  for (const dn of debitNotes) {
    let appliedBeforeCutoff = 0;
    for (const a of dn.allocations || []) {
      const key = a.bill.toString();
      if (billIdSet.has(key)) {
        paidByBill[key] = (paidByBill[key] || 0) + Number(a.amount || 0);
        appliedBeforeCutoff += Number(a.amount || 0);
      }
    }
    const unapplied = round2(dn.grandTotal - appliedBeforeCutoff);
    if (unapplied > 0) {
      unappliedDebitRows.push({
        supplier: dn.supplier?.name,
        billNumber: `${dn.debitNoteNumber} (Debit)`,
        dueDate: dn.date,
        balanceDue: -unapplied,
        daysOverdue: 0,
        bucket: 'Unapplied Debit'
      });
    }
  }

  const rows = bills
    .map((b) => {
      const balanceDue = round2(b.grandTotal - (paidByBill[b._id.toString()] || 0));
      if (balanceDue <= 0) return null;
      const daysOverdue = b.dueDate ? Math.max(0, Math.floor((cutoff - new Date(b.dueDate).getTime()) / 86400000)) : 0;
      return {
        supplier: b.supplier?.name,
        billNumber: b.billNumber,
        dueDate: b.dueDate,
        balanceDue,
        daysOverdue,
        bucket: agingBucket(daysOverdue)
      };
    })
    .filter(Boolean)
    .concat(unappliedDebitRows);

  return { rows, asOf: asOf || null };
}

exports.agedPayables = async (req, res, next) => {
  try {
    res.json(await computeAgedPayables({ asOf: req.query.asOf, supplierId: req.query.supplierId }));
  } catch (err) {
    next(err);
  }
};

const ACTIVE_DOC_STATUSES = new Set(['POSTED', 'PARTIALLY_PAID', 'PAID']);

function buildRegisterResult(docs, { partyField, numberField, priceField }) {
  const summary = {
    totalCount: docs.length,
    activeCount: 0,
    draftCount: 0,
    voidCount: 0,
    paidCount: 0,
    partialCount: 0,
    postedUnpaidCount: 0,
    activeQuantity: 0,
    activeGross: 0,
    activeDiscount: 0,
    activeNet: 0,
    activeTax: 0,
    activeGrandTotal: 0,
    activePaid: 0,
    activeBalanceDue: 0,
    draftGrandTotal: 0,
    voidGrandTotal: 0,
    allGrandTotal: 0
  };

  const rows = docs.map((doc) => {
    let docQty = 0;
    let docGross = 0;
    let docDiscount = 0;

    const items = (doc.items || []).map((it) => {
      const qty = Number(it.quantity || 0);
      const rate = Number(it[priceField] || 0);
      const discRate = Number(it.discountRate || 0);
      const taxRate = Number(it.taxRate || 0);
      const gross = round2(qty * rate);
      const disc = round2((gross * discRate) / 100);
      const net = round2(gross - disc);
      const tax = round2((net * taxRate) / 100);
      const lineTotal = round2(it.lineTotal != null ? it.lineTotal : net + tax);

      docQty = round2(docQty + qty);
      docGross = round2(docGross + gross);
      docDiscount = round2(docDiscount + disc);

      return {
        sku: it.product?.sku || '',
        productName: it.product?.name || it.description || 'Unknown item',
        unit: it.product?.unit || '',
        warehouseName: it.warehouse?.name || '',
        quantity: qty,
        [priceField]: rate,
        grossAmount: gross,
        discountRate: discRate,
        discount: disc,
        netAmount: net,
        taxRate,
        tax,
        lineTotal
      };
    });

    const status = doc.status || 'DRAFT';
    const isActive = ACTIVE_DOC_STATUSES.has(status);
    const netAmount = round2(doc.subTotal != null ? doc.subTotal : docGross - docDiscount);
    const tax = round2(doc.taxTotal || 0);
    const roundOff = round2(doc.roundOff || 0);
    const grandTotal = round2(doc.grandTotal || 0);
    const amountPaid = isActive ? round2(doc.amountPaid || 0) : 0;
    const balanceDue = isActive ? Math.max(0, round2(grandTotal - amountPaid)) : 0;

    summary.allGrandTotal = round2(summary.allGrandTotal + grandTotal);
    if (isActive) {
      summary.activeCount += 1;
      if (status === 'PAID') summary.paidCount += 1;
      else if (status === 'PARTIALLY_PAID') summary.partialCount += 1;
      else summary.postedUnpaidCount += 1;

      summary.activeQuantity = round2(summary.activeQuantity + docQty);
      summary.activeGross = round2(summary.activeGross + docGross);
      summary.activeDiscount = round2(summary.activeDiscount + docDiscount);
      summary.activeNet = round2(summary.activeNet + netAmount);
      summary.activeTax = round2(summary.activeTax + tax);
      summary.activeGrandTotal = round2(summary.activeGrandTotal + grandTotal);
      summary.activePaid = round2(summary.activePaid + amountPaid);
      summary.activeBalanceDue = round2(summary.activeBalanceDue + balanceDue);
    } else if (status === 'VOID') {
      summary.voidCount += 1;
      summary.voidGrandTotal = round2(summary.voidGrandTotal + grandTotal);
    } else {
      summary.draftCount += 1;
      summary.draftGrandTotal = round2(summary.draftGrandTotal + grandTotal);
    }

    const party = doc[partyField];
    return {
      _id: doc._id,
      [numberField]: doc[numberField],
      date: doc.date,
      dueDate: doc.dueDate || null,
      docRef: doc.docRef || '',
      paymentTerms: doc.paymentTerms || '',
      partyId: party?._id || null,
      partyName: party?.name || 'Unknown',
      partyCode: party?.code || '',
      status,
      jvId: doc.journalEntry?._id || null,
      jvNumber: doc.journalEntry?.entryNumber || '',
      createdByName: doc.createdBy?.name || '',
      notes: doc.notes || '',
      itemCount: items.length,
      quantity: docQty,
      grossAmount: docGross,
      discount: docDiscount,
      netAmount,
      tax,
      roundOff,
      grandTotal,
      amountPaid,
      balanceDue,
      items
    };
  });

  return { summary, rows };
}

async function computeInvoiceRegister({ from, to, customerId, status } = {}) {
  const filter = {};
  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = startOfDay(from);
    if (to) filter.date.$lte = endOfDay(to);
  }
  const customerIds = parseIdList(customerId);
  if (customerIds) filter.customer = { $in: customerIds };
  if (status) {
    const statuses = String(status).split(',').map((s) => s.trim()).filter(Boolean);
    if (statuses.length) filter.status = { $in: statuses };
  }

  const invoices = await Invoice.find(filter)
    .populate('customer', 'name code')
    .populate('journalEntry', 'entryNumber')
    .populate('createdBy', 'name email')
    .populate('items.product', 'name sku unit category')
    .populate('items.warehouse', 'name code')
    .sort({ date: -1, invoiceNumber: -1 });

  return buildRegisterResult(invoices, {
    partyField: 'customer',
    numberField: 'invoiceNumber',
    priceField: 'unitPrice'
  });
}

async function computeBillRegister({ from, to, supplierId, status } = {}) {
  const filter = {};
  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = startOfDay(from);
    if (to) filter.date.$lte = endOfDay(to);
  }
  const supplierIds = parseIdList(supplierId);
  if (supplierIds) filter.supplier = { $in: supplierIds };
  if (status) {
    const statuses = String(status).split(',').map((s) => s.trim()).filter(Boolean);
    if (statuses.length) filter.status = { $in: statuses };
  }

  const bills = await Bill.find(filter)
    .populate('supplier', 'name code')
    .populate('journalEntry', 'entryNumber')
    .populate('createdBy', 'name email')
    .populate('items.product', 'name sku unit category')
    .populate('items.warehouse', 'name code')
    .sort({ date: -1, billNumber: -1 });

  return buildRegisterResult(bills, {
    partyField: 'supplier',
    numberField: 'billNumber',
    priceField: 'unitCost'
  });
}

exports.invoiceRegister = async (req, res, next) => {
  try {
    const { from, to, customerId, status } = req.query;
    res.json(await computeInvoiceRegister({ from, to, customerId, status }));
  } catch (err) {
    next(err);
  }
};

exports.billRegister = async (req, res, next) => {
  try {
    const { from, to, supplierId, status } = req.query;
    res.json(await computeBillRegister({ from, to, supplierId, status }));
  } catch (err) {
    next(err);
  }
};

/*
  Pure compute functions, exported alongside the HTTP handlers above so the
  WhatsApp bot can pull the same numbers without an internal HTTP round-trip
  and without duplicating (and risking drift in) the calculation logic.
*/
exports.computeTrialBalance = computeTrialBalance;
exports.computeProfitAndLoss = computeProfitAndLoss;
exports.computeSalesProfitLoss = computeSalesProfitLoss;
exports.computeSalesSummary = computeSalesSummary;
exports.computePurchaseSummary = computePurchaseSummary;
exports.computeInvoiceRegister = computeInvoiceRegister;
exports.computeBillRegister = computeBillRegister;
exports.computeBalanceSheet = computeBalanceSheet;
exports.computeStockSummary = computeStockSummary;
exports.computePendingOrders = computePendingOrders;
exports.computePendingPurchaseOrders = computePendingPurchaseOrders;
exports.computeAgedReceivables = computeAgedReceivables;
exports.computeAgedPayables = computeAgedPayables;
exports.buildCustomerLedger = buildCustomerLedger;
exports.buildSupplierLedger = buildSupplierLedger;
