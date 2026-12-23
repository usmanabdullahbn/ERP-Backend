const mongoose = require('mongoose');

const debitNoteItemSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    description: { type: String, default: '' },
    quantity: { type: Number, required: true, min: 0.001 },
    unitCost: { type: Number, required: true, min: 0 },
    taxRate: { type: Number, default: 0 },
    discountRate: { type: Number, default: 0, min: 0, max: 100 },
    warehouse: { type: mongoose.Schema.Types.ObjectId, ref: 'Warehouse', default: null },
    lineTotal: { type: Number, required: true }
  },
  { _id: false }
);

const debitAllocationSchema = new mongoose.Schema(
  {
    bill: { type: mongoose.Schema.Types.ObjectId, ref: 'Bill', required: true },
    amount: { type: Number, required: true, min: 0.01 },
    appliedAt: { type: Date, default: Date.now }
  },
  { _id: false }
);

const debitNoteSchema = new mongoose.Schema(
  {
    debitNoteNumber: { type: String, required: true, unique: true },
    supplier: { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', required: true },
    sourceBill: { type: mongoose.Schema.Types.ObjectId, ref: 'Bill', default: null },
    date: { type: Date, required: true, default: Date.now },
    docRef: { type: String, default: '', trim: true },
    reason: { type: String, default: '', trim: true },
    // true = physical Purchase Return (items removed from warehouse stock);
    // false = financial Debit Note only (price difference / claim allowance, no stock move).
    returnStock: { type: Boolean, default: true },
    items: { type: [debitNoteItemSchema], required: true },
    subTotal: { type: Number, required: true },
    taxTotal: { type: Number, required: true, default: 0 },
    grandTotal: { type: Number, required: true },
    roundOff: { type: Number, default: 0 },
    allocations: { type: [debitAllocationSchema], default: [] },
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

debitNoteSchema.virtual('remainingCredit').get(function () {
  if (['DRAFT', 'POSTING', 'VOID'].includes(this.status)) return 0;
  return Math.max(0, Math.round((this.grandTotal - (this.amountApplied || 0)) * 100) / 100);
});
debitNoteSchema.set('toJSON', { virtuals: true });
debitNoteSchema.set('toObject', { virtuals: true });

module.exports = mongoose.model('DebitNote', debitNoteSchema);
