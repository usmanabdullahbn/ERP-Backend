const Invoice = require('../models/Invoice');
const CreditNote = require('../models/CreditNote');
const Bill = require('../models/Bill');
const DebitNote = require('../models/DebitNote');
const Product = require('../models/Product');
const BankAccount = require('../models/BankAccount');
const JournalEntry = require('../models/JournalEntry');
const { round2 } = require('../services/ledgerService');

exports.summary = async (req, res, next) => {
  try {
    // Only documents that are live in the books — not drafts, voids or ones mid-posting.
    const LIVE = { status: { $in: ['POSTED', 'PARTIALLY_PAID', 'PAID'] } };
    const LIVE_NOTES = { status: { $in: ['POSTED', 'PARTIALLY_APPLIED', 'APPLIED'] } };
    const [invoices, bills, creditNotes, debitNotes, products, banks] = await Promise.all([
      Invoice.find(LIVE),
      Bill.find(LIVE),
      CreditNote.find(LIVE_NOTES),
      DebitNote.find(LIVE_NOTES),
      Product.find({ type: 'STOCK' }),
      BankAccount.find()
    ]);

    const unappliedCustomerCredits = creditNotes.reduce(
      (s, cn) => s + Math.max(0, (cn.grandTotal || 0) - (cn.amountApplied || 0)),
      0
    );
    const unappliedSupplierDebits = debitNotes.reduce(
      (s, dn) => s + Math.max(0, (dn.grandTotal || 0) - (dn.amountApplied || 0)),
      0
    );

    const totalReceivable = round2(
      invoices.reduce((s, i) => s + (i.grandTotal - i.amountPaid), 0) - unappliedCustomerCredits
    );
    const totalPayable = round2(
      bills.reduce((s, b) => s + (b.grandTotal - b.amountPaid), 0) - unappliedSupplierDebits
    );
    const sales30dGross = invoices
      .filter((i) => Date.now() - new Date(i.date).getTime() <= 30 * 86400000)
      .reduce((s, i) => s + i.grandTotal, 0);
    const returns30d = creditNotes
      .filter((cn) => Date.now() - new Date(cn.date).getTime() <= 30 * 86400000)
      .reduce((s, cn) => s + cn.grandTotal, 0);
    const totalSales30d = round2(sales30dGross - returns30d);
    const totalStockValue = round2(
      products.reduce((s, p) => s + p.stockByWarehouse.reduce((s2, w) => s2 + w.quantity, 0) * (p.costPrice || 0), 0)
    );
    const lowStockCount = products.filter(
      (p) => p.stockByWarehouse.reduce((s, w) => s + w.quantity, 0) <= p.reorderLevel
    ).length;

    let cashAndBank = 0;
    for (const b of banks) {
      const entries = await JournalEntry.find({ 'lines.account': b.account });
      // The opening balance is already in the GL (posted when the bank account was created).
      let balance = 0;
      for (const e of entries) {
        for (const l of e.lines) {
          if (l.account.toString() === b.account.toString()) balance += l.debit - l.credit;
        }
      }
      cashAndBank += balance;
    }

    // Sales trend for last 6 months
    const now = new Date();
    const months = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      months.push({ year: d.getFullYear(), month: d.getMonth(), label: d.toLocaleString('default', { month: 'short' }) });
    }
    const salesTrend = months.map(({ year, month, label }) => {
      const grossMonth = invoices
        .filter((i) => {
          const dt = new Date(i.date);
          return dt.getFullYear() === year && dt.getMonth() === month;
        })
        .reduce((s, i) => s + i.grandTotal, 0);
      const returnsMonth = creditNotes
        .filter((cn) => {
          const dt = new Date(cn.date);
          return dt.getFullYear() === year && dt.getMonth() === month;
        })
        .reduce((s, cn) => s + cn.grandTotal, 0);
      return { label, total: round2(grossMonth - returnsMonth) };
    });

    res.json({
      totalReceivable,
      totalPayable,
      totalSales30d,
      totalStockValue,
      lowStockCount,
      cashAndBank: round2(cashAndBank),
      salesTrend,
      invoiceCount: invoices.length,
      billCount: bills.length
    });
  } catch (err) {
    next(err);
  }
};
