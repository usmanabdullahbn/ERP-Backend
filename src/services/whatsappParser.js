/*
  Deterministic keyword/regex command parser — no AI model involved.
  Understands English + Roman Urdu phrasings for creating a customer or
  supplier (optionally with a phone number), a single structured template
  for creating a sales order, updating a single field on an existing
  record by its code, deleting a record by code, and converting an order
  to an invoice. Returns { action, data } or null when the message
  doesn't match any known command.
*/

const CREATE_VERBS = ['create', 'new', 'make', 'add', 'naya', 'nayi', 'banao', 'bana', 'banana', 'karo'];
const PHONE_WORDS = new Set(['contact', 'number', 'phone', 'mobile', 'cell', 'whatsapp', 'no', 'num']);
const STRIP_WORDS = new Set([
  'create', 'new', 'make', 'add', 'naya', 'nayi', 'banao', 'bana', 'banana', 'karo', 'do',
  'customer', 'supplier', 'please', 'a', 'an', 'the', 'called', 'named', 'name', 'naam',
  'ke', 'ka', 'ki', 'se', 'k', 'and', 'will', 'be', 'is', ...PHONE_WORDS
]);

const PHONE_TOKEN = /^\+?\d[\d-]{3,}$/;

// Code prefix -> entity type, and which fields "<code> update <field> to <value>" allows per entity.
const CODE_PREFIX_TO_ENTITY = { CUST: 'CUSTOMER', SUPP: 'SUPPLIER', SO: 'ORDER', PO: 'PURCHASE_ORDER' };
const UPDATE_FIELD_MAP = {
  CUSTOMER: {
    email: 'email',
    phone: 'phone', number: 'phone', contact: 'phone', mobile: 'phone', whatsapp: 'phone',
    address: 'address',
    name: 'name',
    tax: 'taxNumber', taxnumber: 'taxNumber', taxno: 'taxNumber'
  },
  SUPPLIER: {
    email: 'email',
    phone: 'phone', number: 'phone', contact: 'phone', mobile: 'phone', whatsapp: 'phone',
    address: 'address',
    name: 'name',
    tax: 'taxNumber', taxnumber: 'taxNumber', taxno: 'taxNumber'
  },
  ORDER: {
    notes: 'notes', note: 'notes',
    duedate: 'dueDate', due: 'dueDate'
  },
  PURCHASE_ORDER: {
    notes: 'notes', note: 'notes',
    duedate: 'dueDate', due: 'dueDate'
  }
};

/* Matches "create product <name> [@ <price>]". Reuses the same trailing
   "@ <price>" convention as create order, so the two stay consistent. */
function parseCreateProduct(text) {
  const words = text.toLowerCase().trim().split(/\s+/);
  if (!words.includes('product')) return null;
  if (!CREATE_VERBS.some((verb) => words.includes(verb))) return null;

  const priceMatch = text.match(/@\s*(\d+(?:\.\d+)?)\s*$/);
  const price = priceMatch ? Number(priceMatch[1]) : null;
  const withoutPrice = priceMatch ? text.slice(0, priceMatch.index) : text;

  const nameWords = withoutPrice
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter((w) => w !== 'product' && !STRIP_WORDS.has(w));
  const name = toTitleCase(nameWords.join(' ')).trim();
  if (!name) return null;

  return { action: 'CREATE_PRODUCT', data: { name, price } };
}

function toTitleCase(name) {
  return name
    .split(' ')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

function matchCode(text) {
  const match = text.match(/\b(CUST|SUPP|SO|PO)-(\d+)\b/i);
  if (!match) return null;
  const prefix = match[1].toUpperCase();
  return { entityType: CODE_PREFIX_TO_ENTITY[prefix], code: `${prefix}-${match[2]}` };
}

function parseCreateEntity(text, entityWord, action) {
  const words = text.toLowerCase().trim().split(/\s+/);
  if (!words.includes(entityWord)) return null;
  if (!CREATE_VERBS.some((verb) => words.includes(verb))) return null;

  const phoneToken = words.find((w) => PHONE_TOKEN.test(w));
  const phone = phoneToken ? phoneToken.replace(/-/g, '') : '';

  const nameWords = words.filter((w) => w !== phoneToken && !STRIP_WORDS.has(w));
  const name = toTitleCase(nameWords.join(' ')).trim();

  return { action, data: { name, phone } };
}

/* Matches "create order for <customer>: <qty> x <product> [@ <price>]".
   Orders have too many independent fields (customer, product, quantity,
   price) to reliably free-text parse without an AI model, so this uses a
   fixed template instead of the looser style used for customer/supplier. */
function parseCreateOrder(text) {
  const match = text.match(/create order for\s+([^:]+):\s*(\d+(?:\.\d+)?)\s*x\s*([^@]+?)(?:\s*@\s*(\d+(?:\.\d+)?))?\s*$/i);
  if (!match) return null;

  const customerName = match[1].trim();
  const productName = match[3].trim();
  if (!customerName || !productName) return null;

  return {
    action: 'CREATE_ORDER',
    data: {
      customerName,
      quantity: Number(match[2]),
      productName,
      price: match[4] ? Number(match[4]) : null
    }
  };
}

/*
  Fallback for an order message that mentions both a CUST- and SKU- code but
  doesn't fit the strict "for X: Y x Z" template — e.g. the pieces given on
  separate lines, or in a different order. This is safe specifically because
  codes are unambiguous identifiers, unlike a free-text name/product: there's
  nothing to guess, only to locate. Quantity is read from "qty <n>" /
  "quantity <n>" if present, otherwise the first standalone number left after
  removing both codes.
*/
function parseCreateOrderLoose(text) {
  if (!/\border\b/i.test(text)) return null;

  const custMatch = text.match(/\bCUST-(\d+)\b/i);
  const skuMatch = text.match(/\bSKU-(\d+)\b/i);
  if (!custMatch || !skuMatch) return null;

  let quantity = null;
  const qtyMatch = text.match(/\b(?:qty|quantity)\b\s*[:=]?\s*(\d+(?:\.\d+)?)/i);
  if (qtyMatch) {
    quantity = Number(qtyMatch[1]);
  } else {
    const withoutCodes = text.replace(/\bCUST-\d+\b/gi, ' ').replace(/\bSKU-\d+\b/gi, ' ');
    const bareNum = withoutCodes.match(/\b(\d+(?:\.\d+)?)\b/);
    if (bareNum) quantity = Number(bareNum[1]);
  }
  if (!quantity || quantity <= 0) return null;

  const priceMatch = text.match(/@\s*(\d+(?:\.\d+)?)/);

  return {
    action: 'CREATE_ORDER',
    data: {
      customerName: `CUST-${custMatch[1]}`,
      productName: `SKU-${skuMatch[1]}`,
      quantity,
      price: priceMatch ? Number(priceMatch[1]) : null
    }
  };
}

/*
  Both "create invoice ..." and "create bill ..." post to the ledger/stock
  immediately by default, same as clicking "Save & post" in the web app —
  the word "draft" anywhere in the message switches that off, matching
  "Save as draft" instead. Stripped out before the main regex runs so its
  position in the sentence doesn't matter ("create draft invoice for ..." or
  "... @ 145000 draft" both work).
*/
function extractDraftFlag(text) {
  const isDraft = /\bdraft\b/i.test(text);
  const cleaned = isDraft ? text.replace(/\bdraft\b/gi, ' ').replace(/\s+/g, ' ').trim() : text;
  return { isDraft, cleaned };
}

/* Matches "create invoice for <customer>: <qty> x <product> [@ <price>]" —
   a standalone invoice, independent of the order flow. Distinct from
   "<SO-code> create invoice" (parseConvertOrder below), which always
   requires an SO- code and never matches this "for <name>:" template. */
function parseCreateInvoice(text) {
  const { isDraft, cleaned } = extractDraftFlag(text);
  const match = cleaned.match(/create invoice for\s+([^:]+):\s*(\d+(?:\.\d+)?)\s*x\s*([^@]+?)(?:\s*@\s*(\d+(?:\.\d+)?))?\s*$/i);
  if (!match) return null;

  const customerName = match[1].trim();
  const productName = match[3].trim();
  if (!customerName || !productName) return null;

  return {
    action: 'CREATE_INVOICE',
    data: {
      customerName,
      quantity: Number(match[2]),
      productName,
      price: match[4] ? Number(match[4]) : null,
      draft: isDraft
    }
  };
}

/* Matches "create bill from <supplier>: <qty> x <product> [@ <price>]" —
   mirrors parseCreateInvoice/parseCreateOrder's template exactly, just with
   "from <supplier>" instead of "for <customer>". */
function parseCreateBill(text) {
  const { isDraft, cleaned } = extractDraftFlag(text);
  const match = cleaned.match(/create bill from\s+([^:]+):\s*(\d+(?:\.\d+)?)\s*x\s*([^@]+?)(?:\s*@\s*(\d+(?:\.\d+)?))?\s*$/i);
  if (!match) return null;

  const supplierName = match[1].trim();
  const productName = match[3].trim();
  if (!supplierName || !productName) return null;

  return {
    action: 'CREATE_BILL',
    data: {
      supplierName,
      quantity: Number(match[2]),
      productName,
      draft: isDraft,
      price: match[4] ? Number(match[4]) : null
    }
  };
}

/* Matches "create purchase order from <supplier>: <qty> x <product> [@ <price>]"
   — mirrors parseCreateBill's template exactly. Unlike bills, a purchase
   order never posts to the ledger/stock, so there's no draft flag to strip. */
function parseCreatePurchaseOrder(text) {
  const match = text.match(/create purchase order from\s+([^:]+):\s*(\d+(?:\.\d+)?)\s*x\s*([^@]+?)(?:\s*@\s*(\d+(?:\.\d+)?))?\s*$/i);
  if (!match) return null;

  const supplierName = match[1].trim();
  const productName = match[3].trim();
  if (!supplierName || !productName) return null;

  return {
    action: 'CREATE_PURCHASE_ORDER',
    data: {
      supplierName,
      quantity: Number(match[2]),
      productName,
      price: match[4] ? Number(match[4]) : null
    }
  };
}

/* Matches "create warehouse <name>" — same minimal shape as create
   customer/supplier, but built like parseCreateProduct (explicit word
   filter) since STRIP_WORDS/phone handling don't apply to a warehouse. */
function parseCreateWarehouse(text) {
  const words = text.toLowerCase().trim().split(/\s+/);
  if (!words.includes('warehouse')) return null;
  if (!CREATE_VERBS.some((verb) => words.includes(verb))) return null;

  const nameWords = text
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter((w) => w !== 'warehouse' && !STRIP_WORDS.has(w));
  const name = toTitleCase(nameWords.join(' ')).trim();
  if (!name) return null;

  return { action: 'CREATE_WAREHOUSE', data: { name } };
}

/* Matches "journal debit <account> credit <account> <amount> [narration]" —
   a fixed two-line template. A manual journal entry can in principle have
   many lines, but that's unreasonable to free-text over chat; this covers
   the overwhelmingly common single debit/single credit adjustment. Account
   can be given by code (e.g. "5010") or by name. */
function parseCreateJournal(text) {
  const match = text.match(/^journal\s+debit\s+(.+?)\s+credit\s+(.+?)\s+(\d+(?:\.\d+)?)(?:\s+(.+))?$/i);
  if (!match) return null;

  return {
    action: 'CREATE_JOURNAL',
    data: {
      debitTerm: match[1].trim(),
      creditTerm: match[2].trim(),
      amount: Number(match[3]),
      narration: match[4] ? match[4].trim() : ''
    }
  };
}

/* Matches "increase|decrease stock <product> by <qty> in <warehouse>
   [, <reason>]" — mirrors the web app's Stock Adjustment form (product,
   warehouse, direction, quantity, reason). */
function parseStockAdjustment(text) {
  const match = text.match(/^(increase|decrease)\s+stock\s+(.+?)\s+by\s+(\d+(?:\.\d+)?)\s+in\s+([^,:]+?)(?:\s*[,:]\s*(.+))?$/i);
  if (!match) return null;

  return {
    action: 'STOCK_ADJUSTMENT',
    data: {
      direction: match[1].toLowerCase() === 'increase' ? 'IN' : 'OUT',
      productTerm: match[2].trim(),
      quantity: Number(match[3]),
      warehouseTerm: match[4].trim(),
      note: match[5] ? match[5].trim() : ''
    }
  };
}

/* Matches "create bom for <product>: <qty> x <component>, <qty> x <component>, ..."
   — defines the recipe a later "produce" command runs against. Any
   malformed component segment invalidates the whole command rather than
   silently dropping it, since a partial recipe would be worse than none. */
function parseCreateBom(text) {
  const match = text.match(/^create bom for\s+([^:]+):\s*(.+)$/i);
  if (!match) return null;

  const productTerm = match[1].trim();
  const componentsPart = match[2].trim();
  if (!productTerm || !componentsPart) return null;

  const components = [];
  for (const token of componentsPart.split(',').map((s) => s.trim()).filter(Boolean)) {
    const compMatch = token.match(/^(\d+(?:\.\d+)?)\s*x\s*(.+)$/i);
    if (!compMatch) return null;
    components.push({ quantity: Number(compMatch[1]), componentTerm: compMatch[2].trim() });
  }
  if (!components.length) return null;

  return { action: 'CREATE_BOM', data: { productTerm, components } };
}

/* Matches "produce <qty> x <product> in <warehouse> [, <note>]" — a
   production/assembly run against the product's existing Bill of Materials
   (defined separately in the ERP; this command can't create one). */
function parseCreateAssembly(text) {
  const match = text.match(/^produce\s+(\d+(?:\.\d+)?)\s*x\s*([^,:]+?)\s+in\s+([^,:]+?)(?:\s*[,:]\s*(.+))?$/i);
  if (!match) return null;

  return {
    action: 'CREATE_ASSEMBLY',
    data: {
      quantity: Number(match[1]),
      productTerm: match[2].trim(),
      warehouseTerm: match[3].trim(),
      note: match[4] ? match[4].trim() : ''
    }
  };
}

/* Matches "create account <code> <name> as <type>" — a new Chart of
   Accounts entry. normalBalance is derived from type, not asked for, since
   it's a bookkeeping technicality most users won't know off-hand. */
function parseCreateAccount(text) {
  const match = text.match(/^create account\s+(\S+)\s+(.+?)\s+as\s+(asset|liability|equity|income|expense)\s*$/i);
  if (!match) return null;

  return {
    action: 'CREATE_ACCOUNT',
    data: { code: match[1].trim(), name: match[2].trim(), type: match[3].toUpperCase() }
  };
}

/* Matches "create bank account <name> [<account number>] [opening <amount>]"
   or "create cash account ..." for a CASH-type entry. Reuses the same
   digit-token detection as customer/supplier phone numbers, just applied to
   an account number instead. */
function parseCreateBankAccount(text) {
  const lower = text.toLowerCase().trim();
  const isCash = lower.startsWith('create cash account');
  const isBank = lower.startsWith('create bank account');
  if (!isCash && !isBank) return null;

  let rest = text.trim().slice((isCash ? 'create cash account' : 'create bank account').length).trim();

  let openingBalance = null;
  const openingMatch = rest.match(/\bopening\s+(\d+(?:\.\d+)?)\s*$/i);
  if (openingMatch) {
    openingBalance = Number(openingMatch[1]);
    rest = rest.slice(0, openingMatch.index).trim();
  }

  const words = rest.split(/\s+/).filter(Boolean);
  const acctToken = words.find((w) => PHONE_TOKEN.test(w));
  const accountNumber = acctToken ? acctToken.replace(/-/g, '') : '';
  const name = words.filter((w) => w !== acctToken).join(' ').trim();
  if (!name) return null;

  return {
    action: 'CREATE_BANK_ACCOUNT',
    data: { name, accountNumber, type: isCash ? 'CASH' : 'BANK', openingBalance }
  };
}

/* Matches "deposit <amount> into <bank> from <contra account> [, <note>]" —
   money coming into a bank/cash account from a GL account (e.g. income). */
function parseBankDeposit(text) {
  const match = text.match(/^deposit\s+(\d+(?:\.\d+)?)\s+into\s+([^,:]+?)\s+from\s+([^,:]+?)(?:\s*[,:]\s*(.+))?$/i);
  if (!match) return null;
  return {
    action: 'CREATE_BANK_DEPOSIT',
    data: { amount: Number(match[1]), bankTerm: match[2].trim(), contraTerm: match[3].trim(), note: match[4] ? match[4].trim() : '' }
  };
}

/* Matches "withdraw <amount> from <bank> for <contra account> [, <note>]" —
   money leaving a bank/cash account against a GL account (e.g. an expense). */
function parseBankWithdrawal(text) {
  const match = text.match(/^withdraw\s+(\d+(?:\.\d+)?)\s+from\s+([^,:]+?)\s+for\s+([^,:]+?)(?:\s*[,:]\s*(.+))?$/i);
  if (!match) return null;
  return {
    action: 'CREATE_BANK_WITHDRAWAL',
    data: { amount: Number(match[1]), bankTerm: match[2].trim(), contraTerm: match[3].trim(), note: match[4] ? match[4].trim() : '' }
  };
}

/* Matches "transfer <amount> from <bank> to <bank> [, <note>]" — between
   two of the ERP's own bank/cash accounts. */
function parseBankTransfer(text) {
  const match = text.match(/^transfer\s+(\d+(?:\.\d+)?)\s+from\s+([^,:]+?)\s+to\s+([^,:]+?)(?:\s*[,:]\s*(.+))?$/i);
  if (!match) return null;
  return {
    action: 'CREATE_BANK_TRANSFER',
    data: { amount: Number(match[1]), fromBankTerm: match[2].trim(), toBankTerm: match[3].trim(), note: match[4] ? match[4].trim() : '' }
  };
}

/*
  Shared by parseCreateReceipt/parseCreatePayment: the optional "for ..."
  clause after a receive/pay command. A single bare reference ("INV-0002")
  means "apply the whole payment to this one" — the handler resolves the
  actual amount, capped to what's still owed. Several references need an
  explicit amount each ("INV-0002: 5000, INV-0003: 3000"), since splitting
  a payment across invoices/bills has no other unambiguous default. Leaving
  the whole "for ..." clause off means the receipt/payment is unallocated —
  money on account, not tied to anything yet.
*/
function parseAllocationList(part) {
  if (!part) return null;
  const tokens = part.split(',').map((s) => s.trim()).filter(Boolean);
  const allocations = tokens.map((t) => {
    const m = t.match(/^(\S+)(?:\s*:\s*(\d+(?:\.\d+)?))?$/);
    if (!m) return null;
    return { refTerm: m[1], amount: m[2] ? Number(m[2]) : null };
  });
  if (allocations.some((a) => !a)) return null;
  return allocations;
}

/* Matches "receive <amount> from <customer> into <bank> [for <ref>[: <amt>], ...]". */
function parseCreateReceipt(text) {
  const match = text.match(/^receive\s+(\d+(?:\.\d+)?)\s+from\s+(.+?)\s+into\s+(.+?)(?:\s+for\s+(.+))?$/i);
  if (!match) return null;

  return {
    action: 'CREATE_RECEIPT',
    data: {
      amount: Number(match[1]),
      customerTerm: match[2].trim(),
      bankTerm: match[3].trim(),
      allocations: parseAllocationList(match[4])
    }
  };
}

/* Matches "pay <amount> to <supplier> from <bank> [for <ref>[: <amt>], ...]". */
function parseCreatePayment(text) {
  const match = text.match(/^pay\s+(\d+(?:\.\d+)?)\s+to\s+(.+?)\s+from\s+(.+?)(?:\s+for\s+(.+))?$/i);
  if (!match) return null;

  return {
    action: 'CREATE_PAYMENT',
    data: {
      amount: Number(match[1]),
      supplierTerm: match[2].trim(),
      bankTerm: match[3].trim(),
      allocations: parseAllocationList(match[4])
    }
  };
}

/* Matches "<SO-0001> create/convert ... invoice" — turns an existing order
   into a draft invoice, mirroring the "Convert to invoice" button. */
function parseConvertOrder(text) {
  if (!/\binvoice\b/i.test(text)) return null;
  if (!/\b(create|convert|generate|make|to)\b/i.test(text)) return null;

  const match = text.match(/\bSO-(\d+)\b/i);
  if (!match) return null;

  return { action: 'CONVERT_ORDER', data: { code: `SO-${match[1]}` } };
}

/* Matches "<PO-code> create bill" (and equivalent phrasings) — mirrors
   parseConvertOrder exactly, but requires the literal word "bill" instead
   of "invoice", since a purchase order converts into a Bill, not an Invoice. */
function parseConvertPurchaseOrder(text) {
  if (!/\bbill\b/i.test(text)) return null;
  if (!/\b(create|convert|generate|make|to)\b/i.test(text)) return null;

  const match = text.match(/\bPO-(\d+)\b/i);
  if (!match) return null;

  return { action: 'CONVERT_PURCHASE_ORDER', data: { code: `PO-${match[1]}` } };
}

/* Matches "<CUST-0001|SUPP-0001|SO-0001> update <field> to <value>" (code can
   carry a trailing possessive like "it's"/"its", and word order around the
   code is flexible as long as "<field> to <value>" appears intact). */
function parseUpdateRecord(text) {
  if (!/\bupdate\b/i.test(text)) return null;

  const codeMatch = matchCode(text);
  if (!codeMatch) return null;

  const fieldValueMatch = text.match(/([a-z]+)\s+to\s+(.+)$/i);
  if (!fieldValueMatch) return null;

  const field = UPDATE_FIELD_MAP[codeMatch.entityType]?.[fieldValueMatch[1].toLowerCase()];
  if (!field) return null;

  const value = fieldValueMatch[2].trim();
  if (!value) return null;

  return {
    action: 'UPDATE_RECORD',
    data: { entityType: codeMatch.entityType, code: codeMatch.code, field, value }
  };
}

/* Matches "<code> delete" or "delete <code>", with filler words (please,
   etc.) allowed anywhere. Deletion itself always requires a separate
   YES/NO confirmation — this only detects the intent. */
function parseDeleteRecord(text) {
  if (!/\bdelete\b/i.test(text)) return null;

  const codeMatch = matchCode(text);
  if (!codeMatch) return null;

  return { action: 'DELETE_RECORD', data: codeMatch };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}
function toISODate(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/* "today" / "this year" / default-to-this-month period for report commands
   that take a range (P&L, Trial Balance). */
function resolvePeriod(topic) {
  const today = new Date();
  if (/\btoday\b/.test(topic)) {
    return { from: toISODate(today), to: toISODate(today), label: 'today' };
  }
  if (/\byear\b/.test(topic)) {
    return { from: `${today.getFullYear()}-01-01`, to: toISODate(today), label: 'this year' };
  }
  const firstOfMonth = new Date(today.getFullYear(), today.getMonth(), 1);
  return { from: toISODate(firstOfMonth), to: toISODate(today), label: 'this month' };
}

/* Matches "report <topic>", e.g. "report p&l this month", "report low stock",
   "report aged receivables". Topic keywords are deliberately generous
   (p&l/pl/profit, receivables/aged receivables, etc.) since this is meant
   to be a quick on-the-go check, not a precise query language. */
function parseReport(text) {
  const match = text.match(/^report\s+(.+)$/i);
  if (!match) return null;
  const topic = match[1].toLowerCase().trim();

  if (/^(sales\s*)?invoices?\s*register/.test(topic) || /^all\s*(sales\s*)?invoices?/.test(topic)) {
    return { action: 'REPORT_INVOICE_REGISTER', data: resolvePeriod(topic) };
  }
  if (/^(purchase\s*)?bills?\s*register/.test(topic) || /^all\s*(purchase\s*)?bills?/.test(topic)) {
    return { action: 'REPORT_BILL_REGISTER', data: resolvePeriod(topic) };
  }
  if (/^sales\s*(p&l|pl\b|profit)/.test(topic)) {
    return { action: 'REPORT_SALES_PL', data: resolvePeriod(topic) };
  }
  if (/^sales(\s*summary)?/.test(topic)) {
    return { action: 'REPORT_SALES_SUMMARY', data: resolvePeriod(topic) };
  }
  if (/^purchase(\s*summary)?/.test(topic) || /^purchases/.test(topic)) {
    return { action: 'REPORT_PURCHASE_SUMMARY', data: resolvePeriod(topic) };
  }
  if (/^(p&l|pl\b|profit)/.test(topic)) {
    return { action: 'REPORT_PL', data: resolvePeriod(topic) };
  }
  if (/^balance\s*sheet/.test(topic)) {
    return { action: 'REPORT_BALANCE_SHEET', data: {} };
  }
  if (/^trial\s*balance/.test(topic)) {
    return { action: 'REPORT_TRIAL_BALANCE', data: resolvePeriod(topic) };
  }
  if (/^low\s*stock/.test(topic)) {
    return { action: 'REPORT_STOCK', data: { lowOnly: true } };
  }
  if (/^(stock|inventory)/.test(topic)) {
    return { action: 'REPORT_STOCK', data: { lowOnly: false } };
  }
  if (/^(aged\s*)?receivables?/.test(topic)) {
    return { action: 'REPORT_AGED_RECEIVABLES', data: {} };
  }
  if (/^(aged\s*)?payables?/.test(topic)) {
    return { action: 'REPORT_AGED_PAYABLES', data: {} };
  }
  if (/^(pending\s*)?purchase\s*orders?/.test(topic)) {
    return { action: 'REPORT_PENDING_PURCHASE_ORDERS', data: {} };
  }
  if (/^(pending\s*)?orders?/.test(topic)) {
    return { action: 'REPORT_PENDING_ORDERS', data: {} };
  }

  return null;
}

/* Matches "<CUST-0001|SUPP-0001> balance" — a quick balance lookup, distinct
   from the fuller "report" commands since it's anchored by an unambiguous
   code rather than a topic keyword. */
function parseBalanceLookup(text) {
  if (!/\bbalance\b/i.test(text)) return null;
  const codeMatch = matchCode(text);
  if (!codeMatch || codeMatch.entityType === 'ORDER') return null;
  return { action: 'REPORT_BALANCE', data: codeMatch };
}

const MONTH_NAMES = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7,
  sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11
};

/* Parses a single date term into an ISO "YYYY-MM-DD" string, or null if it
   doesn't match a recognized format. Accepts ISO ("2026-08-20") and the
   "<day> <month name> <year>" style people actually type on WhatsApp
   ("20 aug 26", "20 august 2026"), in either day-first or month-first order. */
function parseNaturalDate(term) {
  const s = term.trim().toLowerCase();

  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${pad2(Number(m[2]))}-${pad2(Number(m[3]))}`;

  m = s.match(/^(\d{1,2})[\s,.\-]+([a-z]+)[\s,.\-]+(\d{2,4})$/);
  if (m && MONTH_NAMES[m[2]] !== undefined) {
    let year = Number(m[3]);
    if (year < 100) year += 2000;
    return `${year}-${pad2(MONTH_NAMES[m[2]] + 1)}-${pad2(Number(m[1]))}`;
  }

  m = s.match(/^([a-z]+)[\s,.\-]+(\d{1,2})[\s,.\-]+(\d{2,4})$/);
  if (m && MONTH_NAMES[m[1]] !== undefined) {
    let year = Number(m[3]);
    if (year < 100) year += 2000;
    return `${year}-${pad2(MONTH_NAMES[m[1]] + 1)}-${pad2(Number(m[2]))}`;
  }

  return null;
}

/* Matches "<name(s)> ledger [from <date> to <date>]", e.g.
   "Ali Traders ledger" or "Ali Traders, Sara Enterprises ledger from 20 aug 26 to 22 aug 26".
   Multiple parties are comma/"and"-separated; the controller also falls back to
   matching known customer/supplier names inside an unseparated blob, since that's
   how people actually type multi-name requests on WhatsApp. Dates are optional —
   omitting them defaults to the trailing 30 days (today back 30 days). */
function parseLedgerRequest(text) {
  const match = text.match(/^(.+?)\s+ledger(?:\s+from\s+(.+?)\s+to\s+(.+?))?$/i);
  if (!match) return null;

  const blob = match[1].trim();
  if (!blob) return null;

  const names = blob
    .split(/\s*,\s*|\s+and\s+/i)
    .map((n) => n.trim())
    .filter(Boolean);
  if (names.length === 0) return null;

  if (!match[2] && !match[3]) {
    const today = new Date();
    const thirtyDaysAgo = new Date(today);
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    return { action: 'REPORT_LEDGER', data: { names, blob, from: toISODate(thirtyDaysAgo), to: toISODate(today) } };
  }

  const from = parseNaturalDate(match[2]);
  const to = parseNaturalDate(match[3]);
  if (!from || !to) {
    return { action: 'REPORT_LEDGER', data: { names, blob, from: null, to: null, dateError: true } };
  }

  return { action: 'REPORT_LEDGER', data: { names, blob, from, to } };
}

const REPORT_ACTIONS = new Set([
  'REPORT_PL', 'REPORT_SALES_PL', 'REPORT_SALES_SUMMARY', 'REPORT_PURCHASE_SUMMARY',
  'REPORT_INVOICE_REGISTER', 'REPORT_BILL_REGISTER',
  'REPORT_BALANCE_SHEET', 'REPORT_TRIAL_BALANCE', 'REPORT_STOCK',
  'REPORT_AGED_RECEIVABLES', 'REPORT_AGED_PAYABLES', 'REPORT_PENDING_ORDERS',
  'REPORT_PENDING_PURCHASE_ORDERS', 'REPORT_BALANCE', 'REPORT_LEDGER'
]);

/* Strips a trailing "as pdf" / "in excel" / "pdf format" / "send as xlsx"
   style modifier off the end of a message. Every prefix word is optional so
   "pdf", "as pdf", "in the pdf", "pdf format" and "send as pdf" all match —
   deliberately loose since this is how people actually type it on WhatsApp. */
const FORMAT_RE = /\s+(?:(?:send|download|export)\s+)?(?:(?:as|in)\s+(?:an?\s+|the\s+)?)?(pdf|excel|xlsx|xls|spreadsheet)(?:\s+format)?\s*$/i;

function extractFormat(text) {
  const match = text.match(FORMAT_RE);
  if (!match) return { format: null, text };
  const word = match[1].toLowerCase();
  const format = word === 'pdf' ? 'pdf' : 'excel';
  return { format, text: text.slice(0, match.index).trim() };
}

function parseCommand(text) {
  if (!text || !text.trim()) return null;

  // Collapse newlines/repeated whitespace to single spaces — WhatsApp's
  // mobile keyboard readily sends multi-line messages, and every regex
  // below is single-line by design.
  const trimmed = text.trim().replace(/\s+/g, ' ');

  // Only honor a trailing format word when the message is a report once it's
  // stripped off — this keeps "create product PDF" (an edge case, but a real
  // one) parsing as a product literally named "PDF" instead of quietly
  // losing part of its name.
  const { format, text: withoutFormat } = extractFormat(trimmed);
  if (format) {
    const command = parseCommandCore(withoutFormat);
    if (command && REPORT_ACTIONS.has(command.action)) {
      command.data.format = format;
      return command;
    }
  }

  return parseCommandCore(trimmed);
}

function parseCommandCore(trimmed) {
  const lower = trimmed.toLowerCase();

  if (lower.includes('logout') || lower.includes('log out')) {
    return { action: 'LOGOUT', data: {} };
  }
  if (lower === 'help' || lower === 'menu') {
    return { action: 'HELP', data: {} };
  }

  const reportCommand = parseReport(trimmed);
  if (reportCommand) return reportCommand;

  const balanceCommand = parseBalanceLookup(trimmed);
  if (balanceCommand) return balanceCommand;

  const ledgerCommand = parseLedgerRequest(trimmed);
  if (ledgerCommand) return ledgerCommand;

  const journalCommand = parseCreateJournal(trimmed);
  if (journalCommand) return journalCommand;

  const stockAdjustmentCommand = parseStockAdjustment(trimmed);
  if (stockAdjustmentCommand) return stockAdjustmentCommand;

  const bomCommand = parseCreateBom(trimmed);
  if (bomCommand) return bomCommand;

  const assemblyCommand = parseCreateAssembly(trimmed);
  if (assemblyCommand) return assemblyCommand;

  const accountCommand = parseCreateAccount(trimmed);
  if (accountCommand) return accountCommand;

  const bankAccountCommand = parseCreateBankAccount(trimmed);
  if (bankAccountCommand) return bankAccountCommand;

  const bankDepositCommand = parseBankDeposit(trimmed);
  if (bankDepositCommand) return bankDepositCommand;

  const bankWithdrawalCommand = parseBankWithdrawal(trimmed);
  if (bankWithdrawalCommand) return bankWithdrawalCommand;

  const bankTransferCommand = parseBankTransfer(trimmed);
  if (bankTransferCommand) return bankTransferCommand;

  const receiptCommand = parseCreateReceipt(trimmed);
  if (receiptCommand) return receiptCommand;

  const paymentCommand = parseCreatePayment(trimmed);
  if (paymentCommand) return paymentCommand;

  const convertCommand = parseConvertOrder(trimmed);
  if (convertCommand) return convertCommand;

  const convertPurchaseOrderCommand = parseConvertPurchaseOrder(trimmed);
  if (convertPurchaseOrderCommand) return convertPurchaseOrderCommand;

  const updateCommand = parseUpdateRecord(trimmed);
  if (updateCommand) return updateCommand;

  const deleteCommand = parseDeleteRecord(trimmed);
  if (deleteCommand) return deleteCommand;

  const orderCommand = parseCreateOrder(trimmed);
  if (orderCommand) return orderCommand;

  const looseOrderCommand = parseCreateOrderLoose(trimmed);
  if (looseOrderCommand) return looseOrderCommand;

  const invoiceCommand = parseCreateInvoice(trimmed);
  if (invoiceCommand) return invoiceCommand;

  const billCommand = parseCreateBill(trimmed);
  if (billCommand) return billCommand;

  const purchaseOrderCommand = parseCreatePurchaseOrder(trimmed);
  if (purchaseOrderCommand) return purchaseOrderCommand;

  const productCommand = parseCreateProduct(trimmed);
  if (productCommand) return productCommand;

  const warehouseCommand = parseCreateWarehouse(trimmed);
  if (warehouseCommand) return warehouseCommand;

  const customerCommand = parseCreateEntity(trimmed, 'customer', 'CREATE_CUSTOMER');
  if (customerCommand) return customerCommand;

  const supplierCommand = parseCreateEntity(trimmed, 'supplier', 'CREATE_SUPPLIER');
  if (supplierCommand) return supplierCommand;

  return null;
}

module.exports = { parseCommand };
