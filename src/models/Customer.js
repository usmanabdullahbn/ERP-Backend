const mongoose = require('mongoose');

const customerSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true },
    name: { type: String, required: true, trim: true },
    email: { type: String, default: '' },
    phone: { type: String, default: '' },
    address: { type: String, default: '' },
    taxNumber: { type: String, default: '' },
    discountRate: { type: Number, default: 0, min: 0, max: 100 },
    openingBalance: { type: Number, default: 0 },
    creditLimit: { type: Number, default: 0 },
    // Optional AR account override (null = default 1100 Accounts Receivable)
    receivableAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'Account', default: null },
    isActive: { type: Boolean, default: true }
  },
  { timestamps: true }
);

module.exports = mongoose.model('Customer', customerSchema);
