const mongoose = require('mongoose');

const creditNoteItemSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    description: { type: String, default: '' },
    quantity: { type: Number, required: true, min: 0.001 },
    unitPrice: { type: Number, required: true, min: 0 },
    taxRate: { type: Number, default: 0 },
    discountRate: { type: Number, default: 0, min: 0, max: 100 },
    warehouse: { type: mongoose.Schema.Types.ObjectId, ref: 'Warehouse', default: null },
    lineTotal: { type: Number, required: true }
  },
  { _id: false }
);

const creditAllocationSchema = new mongoose.Schema(
  {
    invoice: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', required: true },
    amount: { type: Number, required: true, min: 0.01 },
    appliedAt: { type: Date, default: Date.now }
  },
  { _id: false }
);

const creditNoteSchema = new mongoose.Schema(
  {
    creditNoteNumber: { type: String, required: true, unique: true },
    customer: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true },
    sourceInvoice: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', default: null },
    date: { type: Date, required: true, default: Date.now },
    docRef: { type: String, default: '', trim: true },
    reason: { type: String, default: '', trim: true },
    // true = physical Sales Return (items return to warehouse stock & COGS reversed);
    // false = financial Credit Note only (price difference / damage allowance, no stock move).
    returnStock: { type: Boolean, default: true },
    items: { type: [creditNoteItemSchema], required: true },
    subTotal: { type: Number, required: true },
    taxTotal: { type: Number, required: true, default: 0 },
    grandTotal: { type: Number, required: true },
    roundOff: { type: Number, default: 0 },
    allocations: { type: [creditAllocationSchema], default: [] },
    amountApplied: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ['DRAFT', 'POSTING', 'POSTED', 'PARTIALLY_APPLIED', 'APPLIED', 'VOID'],
      default: 'DRAFT'
    },
    notes: { type: String, default: '' },
    journalEntry: { type: mongoose.Schema.Types.ObjectId, ref: 'JournalEntry', default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
  },
  { timestamps: true }
);

creditNoteSchema.virtual('remainingCredit').get(function () {
  if (['DRAFT', 'POSTING', 'VOID'].includes(this.status)) return 0;
  return Math.max(0, Math.round((this.grandTotal - (this.amountApplied || 0)) * 100) / 100);
});
creditNoteSchema.set('toJSON', { virtuals: true });
creditNoteSchema.set('toObject', { virtuals: true });

module.exports = mongoose.model('CreditNote', creditNoteSchema);
