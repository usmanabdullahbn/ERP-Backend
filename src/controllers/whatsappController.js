const User = require('../models/User');
const Role = require('../models/Role');
const Customer = require('../models/Customer');
const { getDefaultDbName, getCurrentDbName, runWithTenant } = require('../services/tenantContext');
const { getMasterModels } = require('../models/masterModels');
const { syncUserMembership, userHasAdminRole } = require('../utils/seed');
const Supplier = require('../models/Supplier');
const Product = require('../models/Product');
const Warehouse = require('../models/Warehouse');
const Order = require('../models/Order');
const Invoice = require('../models/Invoice');
const PurchaseOrder = require('../models/PurchaseOrder');
const Bill = require('../models/Bill');
const Account = require('../models/Account');
const BankAccount = require('../models/BankAccount');
const BankTransaction = require('../models/BankTransaction');
const WhatsAppUser = require('../models/WhatsAppUser');
const WhatsAppMessage = require('../models/WhatsAppMessage');
const { sendWhatsAppMessage, sendWhatsAppDocument, downloadWhatsAppMedia } = require('../services/whatsappService');
const {
  extractPaymentFromScreenshot,
  matchAccountsForScreenshot,
  resolveBankAccountReply,
  resolveContraAccountReply
} = require('../services/screenshotParserService');
const { interpretNaturalLanguageCommand, isReadOnlyAction } = require('../services/aiCommandService');
const { parseCommand } = require('../services/whatsappParser');
const { renderReportPdf, renderReportExcel, humanDate } = require('../services/reportFileService');
const { nextNumber } = require('../services/numberSequence');
const { moveStockWithJournal } = require('../services/stockAccounting');
const { withTransaction } = require('../services/transaction');
const { postJournal, round2, roundedTotal } = require('../services/ledgerService');
const { getAccountByCode } = require('../utils/getAccount');
const BillOfMaterial = require('../models/BillOfMaterial');
const Receipt = require('../models/Receipt');
const Payment = require('../models/Payment');
const { createAssemblyRun } = require('./assemblyController');
const { postInvoice } = require('./invoiceController');
const { postBill } = require('./billController');
const SYS = require('../utils/systemAccounts');
const {
  computeProfitAndLoss,
  computeSalesProfitLoss,
  computeSalesSummary,
  computePurchaseSummary,
  computeBalanceSheet,
  computeTrialBalance,
  computeStockSummary,
  computePendingOrders,
  computePendingPurchaseOrders,
  computeAgedReceivables,
  computeAgedPayables,
  buildCustomerLedger,
  buildSupplierLedger
} = require('./reportController');

const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || 'my_erp_whatsapp_2026';
const SESSION_TIMEOUT_MS = (Number(process.env.WHATSAPP_SESSION_TIMEOUT_MINUTES) || 30) * 60 * 1000;

const WELCOME_MESSAGE =
  '✅ Login successful.\n\n' +
  'You can now use the ERP through WhatsApp.\n\n' +
  'Try:\n' +
  '"create customer Usman"\n' +
  '"create supplier ABC Traders"\n' +
  '"create product Laptop @ 150000"\n' +
  '"create order for Usman: 2 x Laptop @ 150000"\n' +
  '"create purchase order from ABC Traders: 10 x Laptop @ 140000"\n' +
  '"create bill from ABC Traders: 10 x Laptop @ 140000"\n' +
  '"journal debit 5010 credit 1000 5000 Office supplies"\n' +
  '"CUST-0001 update email to usman@example.com"\n' +
  '"report p&l" or "CUST-0002 balance"\n\n' +
  'Send "help" any time to see this again, or "logout" to end your session.';

const HELP_MESSAGE =
  'Available commands:\n\n' +
  '• create customer <name>\n' +
  '• create supplier <name>\n' +
  '• create product <name> [@ <price>]\n' +
  '• create warehouse <name>\n' +
  '• create order for <customer>: <qty> x <product> [@ <price>]\n' +
  '• create invoice for <customer>: <qty> x <product> [@ <price>] [draft]\n' +
  '• create purchase order from <supplier>: <qty> x <product> [@ <price>]\n' +
  '• create bill from <supplier>: <qty> x <product> [@ <price>] [draft]\n' +
  '   (posts immediately by default — add "draft" anywhere to save without posting)\n' +
  '   (customer/supplier/product can be a name or a code/SKU, e.g. CUST-0002 or SKU-00001)\n' +
  '• journal debit <account> credit <account> <amount> [narration]\n' +
  '   (account can be a chart-of-accounts code or name)\n' +
  '• increase|decrease stock <product> by <qty> in <warehouse> [, reason]\n' +
  '• create bom for <product>: <qty> x <component>, <qty> x <component>, ...\n' +
  '• produce <qty> x <product> in <warehouse> [, note]\n' +
  '   (needs a Bill of Materials defined first, see above)\n' +
  '• create account <code> <name> as asset|liability|equity|income|expense\n' +
  '• create bank account <name> [<account #>] [opening <amount>]\n' +
  '• create cash account <name> [opening <amount>]\n' +
  '• deposit <amount> into <bank> from <account> [, note]\n' +
  '• withdraw <amount> from <bank> for <account> [, note]\n' +
  '• transfer <amount> from <bank> to <bank> [, note]\n' +
  '• receive <amount> from <customer> into <bank> [for <invoice#>[: <amt>], ...]\n' +
  '   (omit "for ..." for an unallocated receipt, on the customer\'s account)\n' +
  '• pay <amount> to <supplier> from <bank> [for <bill#>[: <amt>], ...]\n' +
  '   (omit "for ..." for an unallocated payment, on the supplier\'s account)\n' +
  '• <code> update <field> to <value>\n' +
  '   (customer/supplier fields: name, email, phone, address, tax)\n' +
  '   (order/purchase order fields: notes, duedate)\n' +
  '• <code> delete\n' +
  '• <SO-code> create invoice  (converts an order to a draft invoice)\n' +
  '• <PO-code> create bill  (converts a purchase order to a draft bill)\n' +
  '• <CUST/SUPP-code> balance\n' +
  '• <name(s)> ledger [from <date> to <date>]\n' +
  '   (separate multiple names with commas; dates like "20 aug 26" or 2026-08-20; omit dates for the last 30 days)\n' +
  '• report p&l / balance sheet / trial balance [today|this year]\n' +
  '• report stock / low stock\n' +
  '• report aged receivables / aged payables\n' +
  '• report pending orders\n' +
  '• report pending purchase orders\n' +
  '   (add "as pdf" or "as excel" to any report/balance/ledger command to get it as a file, e.g. "report stock as pdf")\n' +
  '• logout';

const NO_PENDING_CONFIRMATION = { action: null, entityType: null, code: null };

/*
  When a message doesn't parse, a generic "couldn't understand" reply is
  unhelpful for a near-miss — someone typing their own take on an order or
  product command needs the exact working syntax, not just "try help".
*/
function fallbackHint(text) {
  const lower = text.toLowerCase();

  if (lower.includes('purchase order')) {
    return (
      "That doesn't match the purchase order format I understand.\n\n" +
      'Use: "create purchase order from <supplier>: <qty> x <product> [@ <price>]"\n\n' +
      'You can use a name or a code/SKU for the supplier and product. Example:\n' +
      '"create purchase order from SUPP-0002: 1 x SKU-00001"'
    );
  }

  if (lower.includes('order')) {
    return (
      "That doesn't match the order format I understand.\n\n" +
      'Use: "create order for <customer>: <qty> x <product> [@ <price>]"\n\n' +
      'You can use a name or a code/SKU for the customer and product. Example:\n' +
      '"create order for CUST-0002: 1 x SKU-00001"'
    );
  }

  if (lower.includes('product')) {
    return (
      "That doesn't match the product format I understand.\n\n" +
      'Use: "create product <name> [@ <price>]"\n\n' +
      'Example: "create product Laptop @ 150000"'
    );
  }

  if (lower.includes('ledger')) {
    return (
      "That doesn't match the ledger format I understand.\n\n" +
      'Use: "<name(s)> ledger [from <date> to <date>]"\n\n' +
      'Separate multiple names with commas, and use dates like "20 aug 26". Example:\n' +
      '"Ali Traders, Sara Enterprises ledger from 20 aug 26 to 22 aug 26"'
    );
  }

  return "Sorry, I couldn't understand that.\n\nTry: \"create customer <name>\", or send \"help\".";
}

/*
  Shared per-entity config for the generic update/delete flows. checkDeleteBlocked
  mirrors the same business rule each entity's own web-app controller already
  enforces (can't delete a customer/supplier with existing invoices/bills, or
  an order that's already been converted to an invoice).
*/
const ENTITY_CONFIG = {
  CUSTOMER: {
    Model: Customer,
    permission: 'sales.manage',
    label: 'customer',
    checkDeleteBlocked: async (record) =>
      (await Invoice.exists({ customer: record._id })) ? 'it has existing invoices' : null
  },
  SUPPLIER: {
    Model: Supplier,
    permission: 'purchases.manage',
    label: 'supplier',
    checkDeleteBlocked: async (record) =>
      (await Bill.exists({ supplier: record._id })) ? 'it has existing bills' : null
  },
  ORDER: {
    Model: Order,
    permission: 'sales.manage',
    label: 'order',
    checkDeleteBlocked: async (record) =>
      record.invoice || record.status === 'INVOICED' ? 'it has already been converted to an invoice' : null
  },
  PURCHASE_ORDER: {
    Model: PurchaseOrder,
    permission: 'purchases.manage',
    label: 'purchase order',
    checkDeleteBlocked: async (record) =>
      record.bill || record.status === 'BILLED' ? 'it has already been converted to a bill' : null
  }
};

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Orders/purchase orders are identified by orderNumber/poNumber, not code —
// every other entity uses code.
function codeFieldFor(entityType) {
  if (entityType === 'ORDER') return 'orderNumber';
  if (entityType === 'PURCHASE_ORDER') return 'poNumber';
  return 'code';
}

function findByCode(entityType, code) {
  const config = ENTITY_CONFIG[entityType];
  return config.Model.findOne({ [codeFieldFor(entityType)]: new RegExp(`^${escapeRegex(code)}$`, 'i') });
}

function capitalize(word) {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

async function getPermissions(waUser) {
  const erpUser = await User.findById(waUser.erpUserId).populate('roles');
  if (!erpUser) return [];
  const multiPerms = (erpUser.roles || []).flatMap((r) => r?.permissions || []);
  if (multiPerms.length) return [...new Set(multiPerms)];
  return erpUser?.role?.permissions || [];
}

function hasPermission(permissions, required) {
  if (permissions.includes('*')) return true;
  const requiredList = Array.isArray(required) ? required : [required];
  return requiredList.some((r) => permissions.includes(r));
}

async function requireReportPermission(waUser) {
  const permissions = await getPermissions(waUser);
  if (hasPermission(permissions, 'reports.view')) return true;
  await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to view reports.");
  return false;
}

function fmt(n) {
  return Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const EXCEL_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/*
  Every report handler builds both a chat-friendly text body and a
  structured spec (see reportFileService). When the user asked for a file
  ("... as pdf" / "... as excel"), this renders and sends it as a WhatsApp
  document instead of text; on any failure (bad WHATSAPP_ACCESS_TOKEN,
  network error, etc.) it falls back to the text body rather than leaving
  the user with no reply at all.
*/
async function deliverReport(waUser, format, spec, textBody) {
  if (!format) {
    await sendWhatsAppMessage(waUser.phoneNumber, textBody);
    return;
  }

  const filenameBase = (spec.title || 'report').replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').toLowerCase() || 'report';

  try {
    if (format === 'pdf') {
      const buffer = await renderReportPdf(spec);
      const result = await sendWhatsAppDocument(waUser.phoneNumber, buffer, `${filenameBase}.pdf`, 'application/pdf', spec.title);
      if (!result.ok) throw new Error(result.error || 'Failed to send PDF');
    } else {
      const buffer = await renderReportExcel(spec);
      const result = await sendWhatsAppDocument(waUser.phoneNumber, buffer, `${filenameBase}.xlsx`, EXCEL_MIME, spec.title);
      if (!result.ok) throw new Error(result.error || 'Failed to send Excel file');
    }
  } catch (err) {
    console.error(`[whatsapp] ${format} report delivery failed:`, err);
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `⚠️ Couldn't generate the ${format.toUpperCase()} file, here it is as text instead:\n\n${textBody}`
    );
  }
}

exports.sendTest = async (req, res) => {
  try {
    const to = req.body?.to || '03492045983';
    if (!to || String(to).length < 10) {
      return res.status(400).json({ message: 'A valid recipient number is required.' });
    }

    const result = await sendWhatsAppMessage(
      to,
      'ERP WhatsApp test message from Ledgerline. Your WhatsApp integration is working.'
    );

    if (!result.ok) {
      return res.status(502).json({ message: result.error, details: result.details });
    }

    console.log('[whatsapp] sent test message to', to);
    return res.json({ ok: true, recipient: to, message: 'WhatsApp test message sent successfully.', data: result.data });
  } catch (err) {
    console.error('[whatsapp] test route error:', err);
    return res.status(500).json({ message: 'Could not send the WhatsApp test message.', error: err.message });
  }
};

exports.verifyWebhook = (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('[whatsapp] webhook verified');
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
};

exports.receiveWebhook = async (req, res) => {
  // Acknowledge immediately; Meta retries if it doesn't get a fast 200.
  res.sendStatus(200);

  try {
    const value = req.body?.entry?.[0]?.changes?.[0]?.value;
    const message = value?.messages?.[0];
    if (!message) return; // status callbacks etc. — nothing to do

    const phoneNumber = message.from;
    const wamid = message.id;
    const text = message.text?.body || message.image?.caption || '';
    const imageMediaId = message.type === 'image' ? message.image?.id : null;
    const phoneNumberId = value?.metadata?.phone_number_id || '';

    if (!phoneNumber || !wamid) return;

    const { MasterCompany, MasterWhatsAppSession } = getMasterModels();
    let activeDbName = getDefaultDbName();
    let matchedDedicated = false;

    if (phoneNumberId) {
      const dedicatedCompany = await MasterCompany.findOne({
        whatsappPhoneNumberId: String(phoneNumberId).trim(),
        isActive: true
      });
      if (dedicatedCompany) {
        activeDbName = dedicatedCompany.dbName;
        matchedDedicated = true;
      }
    }

    if (!matchedDedicated) {
      const waSession = await MasterWhatsAppSession.findOne({ phoneNumber });
      if (waSession?.activeDbName) {
        activeDbName = waSession.activeDbName;
      }
    }

    await runWithTenant(activeDbName, async () => {
      // Claim this message ID atomically so redelivered webhooks are a no-op.
      try {
        await WhatsAppMessage.create({
          whatsappMessageId: wamid,
          phoneNumber,
          message: text || (imageMediaId ? '[image]' : '')
        });
      } catch (err) {
        if (err.code === 11000) return; // already processed
        throw err;
      }

      await handleIncomingMessage(phoneNumber, text, { imageMediaId });
    });
  } catch (err) {
    console.error('[whatsapp] webhook handling error:', err);
  }
};

async function handleIncomingMessage(phoneNumber, text, { imageMediaId } = {}) {
  let waUser = await WhatsAppUser.findOne({ phoneNumber });
  if (!waUser) {
    waUser = await WhatsAppUser.create({ phoneNumber });
  }

  const now = new Date();
  if (waUser.state === 'READY' && now - waUser.lastActivity > SESSION_TIMEOUT_MS) {
    waUser.authenticated = false;
    waUser.state = 'NEW';
    waUser.erpUserId = null;
    waUser.pendingScreenshot = null;
    waUser.pendingAiCommand = null;
    await sendWhatsAppMessage(waUser.phoneNumber, '⏳ Your session expired due to inactivity.');
  }

  waUser.lastActivity = now;
  await waUser.save();

  if (waUser.state !== 'READY') {
    if (imageMediaId && !text) {
      await sendWhatsAppMessage(waUser.phoneNumber, 'Please log in first by sending your ERP email.');
      return;
    }
    await runAuthFlow(waUser, text);
    return;
  }

  await runCommand(waUser, text, { imageMediaId });
}

async function runAuthFlow(waUser, text) {
  const trimmed = text.trim();

  if (waUser.state === 'NEW') {
    waUser.state = 'WAITING_USERNAME';
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Welcome to ERP.\n\nPlease enter your ERP username (email):');
    return;
  }

  if (waUser.state === 'WAITING_USERNAME') {
    waUser.pendingUsername = trimmed;
    waUser.state = 'WAITING_PASSWORD';
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please enter your ERP password:');
    return;
  }

  if (waUser.state === 'WAITING_PASSWORD') {
    const email = waUser.pendingUsername.toLowerCase().trim();
    const { MasterCompany, TenantMembership, MasterWhatsAppSession } = getMasterModels();

    const candidateDbs = [];
    const addCandidate = (dbName) => {
      if (dbName && !candidateDbs.includes(dbName)) candidateDbs.push(dbName);
    };

    addCandidate(getCurrentDbName());

    const memberships = await TenantMembership.find({ email, isActive: true }).populate('company');
    for (const m of memberships) {
      if (m.company && m.company.isActive) addCandidate(m.company.dbName);
      else if (m.dbName) addCandidate(m.dbName);
    }
    addCandidate(getDefaultDbName());

    let matchedUser = null;
    let matchedDbName = null;

    for (const dbName of candidateDbs) {
      // eslint-disable-next-line no-await-in-loop
      const u = await runWithTenant(dbName, async () => {
        const found = await User.findOne({ email }).select('+password').populate('roles');
        if (!found || !found.isActive) return null;
        const ok = await found.comparePassword(trimmed);
        return ok ? found : null;
      });
      if (u) {
        matchedUser = u;
        matchedDbName = dbName;
        break;
      }
    }

    if (!matchedUser) {
      waUser.state = 'WAITING_USERNAME';
      waUser.pendingUsername = '';
      await waUser.save();
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '❌ Invalid username or password.\n\nPlease enter your ERP username (email):'
      );
      return;
    }

    // Reset any pending state on the original DB if we matched on a different tenant DB
    if (matchedDbName !== getCurrentDbName()) {
      waUser.state = 'NEW';
      waUser.pendingUsername = '';
      await waUser.save();
    }

    const activeCompany = await MasterCompany.findOne({ dbName: matchedDbName });
    await MasterWhatsAppSession.findOneAndUpdate(
      { phoneNumber: waUser.phoneNumber },
      {
        $set: {
          phoneNumber: waUser.phoneNumber,
          email,
          activeDbName: matchedDbName,
          activeCompanyName: activeCompany?.name || 'Hussain uPVC',
          activeCompanyCode: activeCompany?.code || 'HUSSAIN-UPVC'
        }
      },
      { upsert: true, new: true }
    );

    await runWithTenant(matchedDbName, async () => {
      let targetWaUser = await WhatsAppUser.findOne({ phoneNumber: waUser.phoneNumber });
      if (!targetWaUser) {
        targetWaUser = new WhatsAppUser({ phoneNumber: waUser.phoneNumber });
      }
      targetWaUser.erpUserId = matchedUser._id;
      targetWaUser.authenticated = true;
      targetWaUser.state = 'READY';
      targetWaUser.pendingUsername = '';
      targetWaUser.lastActivity = new Date();
      await targetWaUser.save();
    });

    const companyHeader = activeCompany
      ? `🏢 Active company: *${activeCompany.name}* (${activeCompany.code})\n` +
        'Send "companies" or "switch company <code>" anytime to switch.\n\n'
      : '';

    await sendWhatsAppMessage(waUser.phoneNumber, companyHeader + WELCOME_MESSAGE);
    return;
  }
}

/*
  A WhatsApp message can contain several newline-separated lines — either
  because the user deliberately pasted/typed a batch of commands, or because
  the client soft-wrapped one long line (which never inserts a real newline,
  so that case always lands here as a single line anyway). Each line is
  parsed and dispatched independently, in order, with its own reply, so a
  batch behaves exactly like sending the same lines as separate messages.
*/
async function runCommand(waUser, text, { imageMediaId } = {}) {
  const wholeCommand = parseCommand(text);

  // A pending delete confirmation captures the reply unless it's a logout —
  // that always stays available as an escape hatch. This is checked against
  // the whole message, never a split line, since a YES/NO answer is always
  // its own standalone reply, not part of a batch.
  if (waUser.pendingConfirmation?.action && wholeCommand?.action !== 'LOGOUT') {
    await handleDeleteConfirmation(waUser, text);
    return;
  }

  if (imageMediaId) {
    await handlePaymentScreenshot(waUser, imageMediaId, text);
    return;
  }

  if (waUser.pendingScreenshot?.step && wholeCommand?.action !== 'LOGOUT') {
    await handlePendingScreenshotReply(waUser, text);
    return;
  }

  if (waUser.pendingAiCommand?.commandText && wholeCommand?.action !== 'LOGOUT') {
    await handlePendingAiCommandConfirmation(waUser, text);
    return;
  }

  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

  if (lines.length <= 1) {
    await dispatchLine(waUser, wholeCommand, text);
    return;
  }

  for (const line of lines) {
    await dispatchLine(waUser, parseCommand(line), line);
  }
}

async function handleWhatsAppMultiCompanyCommand(waUser, rawText) {
  const trimmed = String(rawText || '').trim();
  const lower = trimmed.toLowerCase();

  if (lower !== 'companies' && !lower.startsWith('switch company ')) {
    return false;
  }

  const currentErpUser = await User.findById(waUser.erpUserId).populate('roles');
  if (!currentErpUser) return false;

  const email = currentErpUser.email.toLowerCase().trim();
  const { MasterCompany, TenantMembership, MasterWhatsAppSession } = getMasterModels();
  const memberships = await TenantMembership.find({ email, isActive: true }).populate('company');
  const isDefaultCompanyAdmin =
    getCurrentDbName() === getDefaultDbName() && userHasAdminRole(currentErpUser);
  const isSuperAdmin =
    isDefaultCompanyAdmin || memberships.some((m) => m.isSuperAdmin && m.isActive);

  const companies = isSuperAdmin
    ? await MasterCompany.find({ isActive: true }).sort({ isDefault: -1, name: 1 })
    : memberships.map((m) => m.company).filter((c) => c && c.isActive);

  if (lower === 'companies') {
    const activeDb = getCurrentDbName();
    const lines = companies.map(
      (c) => `${c.dbName === activeDb ? '✅' : '•'} *${c.name}* (${c.code})`
    );
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `🏢 *Your Companies:*\n\n${lines.join('\n') || '• Default Company'}\n\nSend "switch company <code>" to switch.`
    );
    return true;
  }

  const targetQuery = trimmed.slice('switch company '.length).trim();
  const targetCompany = companies.find(
    (c) =>
      c.code.toLowerCase() === targetQuery.toLowerCase() ||
      c.name.toLowerCase() === targetQuery.toLowerCase()
  );

  if (!targetCompany) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `❌ Company "${targetQuery}" not found or not accessible.\nSend "companies" to see available companies.`
    );
    return true;
  }

  const currentWithHash = await User.findById(currentErpUser._id).select('+password');

  await runWithTenant(targetCompany.dbName, async () => {
    let targetUser = await User.findOne({ email }).populate('roles');
    if (!targetUser && isSuperAdmin && currentWithHash) {
      let adminRole = await Role.findOne({ name: 'Admin' });
      if (!adminRole) {
        adminRole = await Role.create({
          name: 'Admin',
          description: 'Full system access',
          permissions: ['*'],
          isSystem: true
        });
      }
      const inserted = await User.collection.insertOne({
        name: currentWithHash.name,
        email,
        password: currentWithHash.password,
        roles: [adminRole._id],
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date()
      });
      targetUser = await User.findById(inserted.insertedId).populate('roles');
      await syncUserMembership(targetUser, targetCompany.dbName, { isSuperAdmin: true });
    }

    if (!targetUser || !targetUser.isActive) {
      throw new Error('User is not active in target company.');
    }

    let targetWaUser = await WhatsAppUser.findOne({ phoneNumber: waUser.phoneNumber });
    if (!targetWaUser) {
      targetWaUser = new WhatsAppUser({ phoneNumber: waUser.phoneNumber });
    }
    targetWaUser.erpUserId = targetUser._id;
    targetWaUser.authenticated = true;
    targetWaUser.state = 'READY';
    targetWaUser.lastActivity = new Date();
    await targetWaUser.save();
  });

  await MasterWhatsAppSession.findOneAndUpdate(
    { phoneNumber: waUser.phoneNumber },
    {
      $set: {
        phoneNumber: waUser.phoneNumber,
        email,
        activeDbName: targetCompany.dbName,
        activeCompanyName: targetCompany.name,
        activeCompanyCode: targetCompany.code
      }
    },
    { upsert: true, new: true }
  );

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `✅ Switched active company to *${targetCompany.name}* (${targetCompany.code}).`
  );
  return true;
}

async function dispatchLine(waUser, command, rawText, { skipAiFallback = false } = {}) {
  if (await handleWhatsAppMultiCompanyCommand(waUser, rawText)) {
    return;
  }

  if (!command) {
    if (!skipAiFallback) {
      const handled = await handleAiCommandFallback(waUser, rawText);
      if (handled) return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, fallbackHint(rawText));
    return;
  }

  if (command.action === 'LOGOUT') {
    waUser.authenticated = false;
    waUser.state = 'NEW';
    waUser.erpUserId = null;
    waUser.pendingConfirmation = NO_PENDING_CONFIRMATION;
    waUser.pendingScreenshot = null;
    waUser.pendingAiCommand = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'You have been logged out.');
    return;
  }

  if (command.action === 'HELP') {
    await sendWhatsAppMessage(waUser.phoneNumber, HELP_MESSAGE);
    return;
  }

  if (command.action === 'CREATE_CUSTOMER') {
    await handleCreateCustomer(waUser, command.data);
  }

  if (command.action === 'CREATE_SUPPLIER') {
    await handleCreateSupplier(waUser, command.data);
  }

  if (command.action === 'CREATE_ORDER') {
    await handleCreateOrder(waUser, command.data);
  }

  if (command.action === 'CREATE_PURCHASE_ORDER') {
    await handleCreatePurchaseOrder(waUser, command.data);
  }

  if (command.action === 'CREATE_PRODUCT') {
    await handleCreateProduct(waUser, command.data);
  }

  if (command.action === 'CREATE_WAREHOUSE') {
    await handleCreateWarehouse(waUser, command.data);
  }

  if (command.action === 'CREATE_INVOICE') {
    await handleCreateInvoice(waUser, command.data);
  }

  if (command.action === 'CREATE_BILL') {
    await handleCreateBill(waUser, command.data);
  }

  if (command.action === 'CREATE_JOURNAL') {
    await handleCreateJournal(waUser, command.data);
  }

  if (command.action === 'STOCK_ADJUSTMENT') {
    await handleStockAdjustment(waUser, command.data);
  }

  if (command.action === 'CREATE_BOM') {
    await handleCreateBom(waUser, command.data);
  }

  if (command.action === 'CREATE_ASSEMBLY') {
    await handleCreateAssembly(waUser, command.data);
  }

  if (command.action === 'CREATE_ACCOUNT') {
    await handleCreateAccount(waUser, command.data);
  }

  if (command.action === 'CREATE_BANK_ACCOUNT') {
    await handleCreateBankAccount(waUser, command.data);
  }

  if (command.action === 'CREATE_BANK_DEPOSIT') {
    await handleBankDeposit(waUser, command.data);
  }

  if (command.action === 'CREATE_BANK_WITHDRAWAL') {
    await handleBankWithdrawal(waUser, command.data);
  }

  if (command.action === 'CREATE_BANK_TRANSFER') {
    await handleBankTransfer(waUser, command.data);
  }

  if (command.action === 'CREATE_RECEIPT') {
    await handleCreateReceipt(waUser, command.data);
  }

  if (command.action === 'CREATE_PAYMENT') {
    await handleCreatePayment(waUser, command.data);
  }

  if (command.action === 'UPDATE_RECORD') {
    await handleUpdateRecord(waUser, command.data);
  }

  if (command.action === 'DELETE_RECORD') {
    await handleDeleteRecord(waUser, command.data);
  }

  if (command.action === 'CONVERT_ORDER') {
    await handleConvertOrder(waUser, command.data);
  }

  if (command.action === 'CONVERT_PURCHASE_ORDER') {
    await handleConvertPurchaseOrder(waUser, command.data);
  }

  if (command.action === 'REPORT_BALANCE') {
    await handleReportBalance(waUser, command.data);
  }

  if (command.action === 'REPORT_LEDGER') {
    await handleReportLedger(waUser, command.data);
  }

  if (command.action === 'REPORT_PL') {
    await handleReportPL(waUser, command.data);
  }

  if (command.action === 'REPORT_SALES_PL') {
    await handleReportSalesPL(waUser, command.data);
  }

  if (command.action === 'REPORT_SALES_SUMMARY') {
    await handleReportSalesSummary(waUser, command.data);
  }

  if (command.action === 'REPORT_PURCHASE_SUMMARY') {
    await handleReportPurchaseSummary(waUser, command.data);
  }

  if (command.action === 'REPORT_BALANCE_SHEET') {
    await handleReportBalanceSheet(waUser, command.data);
  }

  if (command.action === 'REPORT_TRIAL_BALANCE') {
    await handleReportTrialBalance(waUser, command.data);
  }

  if (command.action === 'REPORT_STOCK') {
    await handleReportStock(waUser, command.data);
  }

  if (command.action === 'REPORT_AGED_RECEIVABLES') {
    await handleReportAgedReceivables(waUser, command.data);
  }

  if (command.action === 'REPORT_AGED_PAYABLES') {
    await handleReportAgedPayables(waUser, command.data);
  }

  if (command.action === 'REPORT_PENDING_ORDERS') {
    await handleReportPendingOrders(waUser, command.data);
  }

  if (command.action === 'REPORT_PENDING_PURCHASE_ORDERS') {
    await handleReportPendingPurchaseOrders(waUser, command.data);
  }
}

async function handleCreateCustomer(waUser, data) {
  const { name, phone } = data;

  if (!name) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      'Please provide the customer name.\n\nExample: "create customer Usman"'
    );
    return;
  }

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'sales.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to create customers.");
    return;
  }

  const existing = await Customer.findOne({ name: new RegExp(`^${escapeRegex(name)}$`, 'i') });
  if (existing) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `⚠️ Customer already exists.\n\nCustomer: ${existing.name}\nCustomer ID: ${existing.code}`
    );
    return;
  }

  try {
    const code = await nextNumber('customer', 'CUST', 4);
    const customer = await Customer.create({ code, name, phone: phone || '' });
    const phoneLine = customer.phone ? `\nPhone: ${customer.phone}` : '';
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Customer created successfully.\n\nName: ${customer.name}${phoneLine}\nCustomer ID: ${customer.code}`
    );
  } catch (err) {
    console.error('[whatsapp] create customer failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Customer could not be created. Please try again.');
  }
}

async function handleCreateSupplier(waUser, data) {
  const { name, phone } = data;

  if (!name) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      'Please provide the supplier name.\n\nExample: "create supplier ABC Traders"'
    );
    return;
  }

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'purchases.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to create suppliers.");
    return;
  }

  const existing = await Supplier.findOne({ name: new RegExp(`^${escapeRegex(name)}$`, 'i') });
  if (existing) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `⚠️ Supplier already exists.\n\nSupplier: ${existing.name}\nSupplier ID: ${existing.code}`
    );
    return;
  }

  try {
    const code = await nextNumber('supplier', 'SUPP', 4);
    const supplier = await Supplier.create({ code, name, phone: phone || '' });
    const phoneLine = supplier.phone ? `\nPhone: ${supplier.phone}` : '';
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Supplier created successfully.\n\nName: ${supplier.name}${phoneLine}\nSupplier ID: ${supplier.code}`
    );
  } catch (err) {
    console.error('[whatsapp] create supplier failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Supplier could not be created. Please try again.');
  }
}

/*
  Looks a term up by exact code/SKU first (unambiguous by definition), then by
  exact name, then falls back to a substring name search. Never guesses
  between multiple candidates — the AI-generation risk this bot is built to
  avoid (inventing IDs) applies just as much to a regex parser, so ambiguous
  matches are always handed back to the user to disambiguate.
*/
async function findSingleMatch(Model, term, waUser, label, codeField = 'code') {
  const trimmed = term.trim();

  const byCode = await Model.findOne({ [codeField]: new RegExp(`^${escapeRegex(trimmed)}$`, 'i') });
  if (byCode) return byCode;

  const exact = await Model.find({ name: new RegExp(`^${escapeRegex(trimmed)}$`, 'i') });
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    const list = exact.map((m) => `• ${m.name} (${m[codeField]})`).join('\n');
    await sendWhatsAppMessage(waUser.phoneNumber, `I found multiple ${label}s named "${trimmed}":\n\n${list}\n\nPlease specify which one (use its code/SKU).`);
    return null;
  }

  const partial = await Model.find({ name: new RegExp(escapeRegex(trimmed), 'i') }).limit(6);
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    const list = partial.map((m) => `• ${m.name} (${m[codeField]})`).join('\n');
    await sendWhatsAppMessage(waUser.phoneNumber, `I found multiple ${label}s matching "${trimmed}":\n\n${list}\n\nPlease use the exact name or code/SKU.`);
    return null;
  }

  await sendWhatsAppMessage(waUser.phoneNumber, `❌ No ${label} found matching "${trimmed}". Please check the spelling/code or create it first.`);
  return null;
}

async function handleCreateOrder(waUser, data) {
  const { customerName, quantity, productName, price } = data;

  if (!(quantity > 0)) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Quantity must be greater than zero.');
    return;
  }

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'sales.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to create orders.");
    return;
  }

  const customerDoc = await findSingleMatch(Customer, customerName, waUser, 'customer');
  if (!customerDoc) return;

  const productDoc = await findSingleMatch(Product, productName, waUser, 'product', 'sku');
  if (!productDoc) return;

  const warehouse = (await Warehouse.findOne({ isDefault: true })) || (await Warehouse.findOne());
  if (!warehouse) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ No warehouse is configured. Add one in the ERP first.');
    return;
  }

  const unitPrice = price != null ? price : productDoc.salePrice;
  const taxRate = productDoc.taxRate || 0;
  const discountRate = Number(customerDoc.discountRate || 0);

  const lineBase = round2(quantity * unitPrice);
  const discountAmount = round2((lineBase * discountRate) / 100);
  const taxableBase = round2(lineBase - discountAmount);
  const lineTax = round2((taxableBase * taxRate) / 100);
  const lineTotal = round2(taxableBase + lineTax);

  try {
    const orderNumber = await nextNumber('salesOrder', 'SO');
    const order = await Order.create({
      orderNumber,
      customer: customerDoc._id,
      date: new Date(),
      items: [{
        product: productDoc._id,
        quantity,
        unitPrice,
        taxRate,
        discountRate,
        warehouse: warehouse._id,
        lineTotal
      }],
      subTotal: taxableBase,
      taxTotal: lineTax,
      ...roundedTotal(taxableBase, lineTax),
      status: 'OPEN',
      createdBy: waUser.erpUserId
    });

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Order created.\n\nOrder #: ${order.orderNumber}\nCustomer: ${customerDoc.name}\nItem: ${quantity} x ${productDoc.name} @ ${unitPrice}\nTotal: ${lineTotal}\n\nWhen ready: "${order.orderNumber} create invoice"`
    );
  } catch (err) {
    console.error('[whatsapp] create order failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Order could not be created. Please try again.');
  }
}

async function handleCreatePurchaseOrder(waUser, data) {
  const { supplierName, quantity, productName, price } = data;

  if (!(quantity > 0)) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Quantity must be greater than zero.');
    return;
  }

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'purchases.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to create purchase orders.");
    return;
  }

  const supplierDoc = await findSingleMatch(Supplier, supplierName, waUser, 'supplier');
  if (!supplierDoc) return;

  const productDoc = await findSingleMatch(Product, productName, waUser, 'product', 'sku');
  if (!productDoc) return;

  const warehouse = (await Warehouse.findOne({ isDefault: true })) || (await Warehouse.findOne());
  if (!warehouse) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ No warehouse is configured. Add one in the ERP first.');
    return;
  }

  const unitCost = price != null ? price : productDoc.costPrice;
  const taxRate = productDoc.taxRate || 0;
  const discountRate = 0;

  const lineBase = round2(quantity * unitCost);
  const discountAmount = round2((lineBase * discountRate) / 100);
  const taxableBase = round2(lineBase - discountAmount);
  const lineTax = round2((taxableBase * taxRate) / 100);
  const lineTotal = round2(taxableBase + lineTax);

  try {
    const poNumber = await nextNumber('purchaseOrder', 'PO');
    const po = await PurchaseOrder.create({
      poNumber,
      supplier: supplierDoc._id,
      date: new Date(),
      items: [{
        product: productDoc._id,
        quantity,
        unitCost,
        taxRate,
        discountRate,
        warehouse: warehouse._id,
        lineTotal
      }],
      subTotal: taxableBase,
      taxTotal: lineTax,
      ...roundedTotal(taxableBase, lineTax),
      status: 'OPEN',
      createdBy: waUser.erpUserId
    });

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Purchase order created.\n\nPO #: ${po.poNumber}\nSupplier: ${supplierDoc.name}\nItem: ${quantity} x ${productDoc.name} @ ${unitCost}\nTotal: ${lineTotal}\n\nWhen ready: "${po.poNumber} create bill"`
    );
  } catch (err) {
    console.error('[whatsapp] create purchase order failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Purchase order could not be created. Please try again.');
  }
}

async function handleCreateProduct(waUser, data) {
  const { name, price } = data;

  if (!name) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      'Please provide the product name.\n\nExample: "create product Laptop @ 150000"'
    );
    return;
  }

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'inventory.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to create products.");
    return;
  }

  const existing = await Product.findOne({ name: new RegExp(`^${escapeRegex(name)}$`, 'i') });
  if (existing) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `⚠️ Product already exists.\n\nProduct: ${existing.name}\nSKU: ${existing.sku}`
    );
    return;
  }

  try {
    const sku = await nextNumber('product', 'SKU', 5);
    const product = await Product.create({ sku, name, salePrice: price || 0 });
    const priceLine = product.salePrice ? `\nSale price: ${product.salePrice}` : '';
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Product created successfully.\n\nName: ${product.name}${priceLine}\nSKU: ${product.sku}`
    );
  } catch (err) {
    console.error('[whatsapp] create product failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Product could not be created. Please try again.');
  }
}

async function handleCreateWarehouse(waUser, data) {
  const { name } = data;

  if (!name) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      'Please provide the warehouse name.\n\nExample: "create warehouse Main Store"'
    );
    return;
  }

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'inventory.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to create warehouses.");
    return;
  }

  const existing = await Warehouse.findOne({ name: new RegExp(`^${escapeRegex(name)}$`, 'i') });
  if (existing) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `⚠️ Warehouse already exists.\n\nWarehouse: ${existing.name}\nCode: ${existing.code}`
    );
    return;
  }

  try {
    const code = await nextNumber('warehouse', 'WH', 3);
    const warehouse = await Warehouse.create({ code, name });
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Warehouse created successfully.\n\nName: ${warehouse.name}\nCode: ${warehouse.code}`
    );
  } catch (err) {
    console.error('[whatsapp] create warehouse failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Warehouse could not be created. Please try again.');
  }
}

/* Standalone draft invoice — independent of the order flow. Saved as DRAFT,
   same as an order->invoice conversion, so it still needs posting from the
   ERP before it affects stock or the ledger. */
async function handleCreateInvoice(waUser, data) {
  const { customerName, quantity, productName, price, draft } = data;

  if (!(quantity > 0)) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Quantity must be greater than zero.');
    return;
  }

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'sales.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to create invoices.");
    return;
  }

  const customerDoc = await findSingleMatch(Customer, customerName, waUser, 'customer');
  if (!customerDoc) return;

  const productDoc = await findSingleMatch(Product, productName, waUser, 'product', 'sku');
  if (!productDoc) return;

  const warehouse = (await Warehouse.findOne({ isDefault: true })) || (await Warehouse.findOne());
  if (!warehouse) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ No warehouse is configured. Add one in the ERP first.');
    return;
  }

  const unitPrice = price != null ? price : productDoc.salePrice;
  const taxRate = productDoc.taxRate || 0;
  const discountRate = Number(customerDoc.discountRate || 0);

  const lineBase = round2(quantity * unitPrice);
  const discountAmount = round2((lineBase * discountRate) / 100);
  const taxableBase = round2(lineBase - discountAmount);
  const lineTax = round2((taxableBase * taxRate) / 100);
  const lineTotal = round2(taxableBase + lineTax);

  let invoice;
  try {
    const invoiceNumber = await nextNumber('invoice', 'INV');
    invoice = await Invoice.create({
      invoiceNumber,
      customer: customerDoc._id,
      date: new Date(),
      items: [{
        product: productDoc._id,
        quantity,
        unitPrice,
        taxRate,
        discountRate,
        warehouse: warehouse._id,
        lineTotal
      }],
      subTotal: taxableBase,
      taxTotal: lineTax,
      ...roundedTotal(taxableBase, lineTax),
      status: 'DRAFT',
      createdBy: waUser.erpUserId
    });
  } catch (err) {
    console.error('[whatsapp] create invoice failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Invoice could not be created. Please try again.');
    return;
  }

  const base = `Invoice #: ${invoice.invoiceNumber}\nCustomer: ${customerDoc.name}\nItem: ${quantity} x ${productDoc.name} @ ${unitPrice}\nTotal: ${lineTotal}`;

  // Posts immediately by default, same as "Save & post" in the web app —
  // "draft" in the message is what opts back into staying a draft.
  if (draft) {
    await sendWhatsAppMessage(waUser.phoneNumber, `✅ Invoice created as draft.\n\n${base}\n\nPost it from the ERP when ready.`);
    return;
  }

  try {
    await withTransaction(() => postInvoice(invoice._id, waUser.erpUserId));
    await sendWhatsAppMessage(waUser.phoneNumber, `✅ Invoice created and posted.\n\n${base}`);
  } catch (err) {
    await sendWhatsAppMessage(waUser.phoneNumber, `⚠️ Invoice created, but could not be posted — it's saved as a draft.\n\n${base}\n\nReason: ${err.message}`);
  }
}

/* Standalone bill, mirroring handleCreateInvoice — posts immediately by
   default (see extractDraftFlag in the parser), staying a draft only when
   the message says "draft". */
async function handleCreateBill(waUser, data) {
  const { supplierName, quantity, productName, price, draft } = data;

  if (!(quantity > 0)) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Quantity must be greater than zero.');
    return;
  }

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'purchases.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to create bills.");
    return;
  }

  const supplierDoc = await findSingleMatch(Supplier, supplierName, waUser, 'supplier');
  if (!supplierDoc) return;

  const productDoc = await findSingleMatch(Product, productName, waUser, 'product', 'sku');
  if (!productDoc) return;

  const warehouse = (await Warehouse.findOne({ isDefault: true })) || (await Warehouse.findOne());
  if (!warehouse) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ No warehouse is configured. Add one in the ERP first.');
    return;
  }

  const unitCost = price != null ? price : productDoc.costPrice;
  const taxRate = productDoc.taxRate || 0;

  const lineBase = round2(quantity * unitCost);
  const lineTax = round2((lineBase * taxRate) / 100);
  const lineTotal = round2(lineBase + lineTax);

  let bill;
  try {
    const billNumber = await nextNumber('bill', 'BILL');
    bill = await Bill.create({
      billNumber,
      supplier: supplierDoc._id,
      date: new Date(),
      items: [{
        product: productDoc._id,
        quantity,
        unitCost,
        taxRate,
        discountRate: 0,
        warehouse: warehouse._id,
        lineTotal
      }],
      subTotal: lineBase,
      taxTotal: lineTax,
      ...roundedTotal(lineBase, lineTax),
      status: 'DRAFT',
      createdBy: waUser.erpUserId
    });
  } catch (err) {
    console.error('[whatsapp] create bill failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Bill could not be created. Please try again.');
    return;
  }

  const base = `Bill #: ${bill.billNumber}\nSupplier: ${supplierDoc.name}\nItem: ${quantity} x ${productDoc.name} @ ${unitCost}\nTotal: ${lineTotal}`;

  if (draft) {
    await sendWhatsAppMessage(waUser.phoneNumber, `✅ Bill created as draft.\n\n${base}\n\nPost it from the ERP when ready.`);
    return;
  }

  try {
    await withTransaction(() => postBill(bill._id, waUser.erpUserId));
    await sendWhatsAppMessage(waUser.phoneNumber, `✅ Bill created and posted.\n\n${base}`);
  } catch (err) {
    await sendWhatsAppMessage(waUser.phoneNumber, `⚠️ Bill created, but could not be posted — it's saved as a draft.\n\n${base}\n\nReason: ${err.message}`);
  }
}

/* Manual journal entry, fixed to a single debit/single credit line — see
   parseCreateJournal for why free-text multi-line entries aren't supported. */
async function handleCreateJournal(waUser, data) {
  const { debitTerm, creditTerm, amount, narration } = data;

  if (!(amount > 0)) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Amount must be greater than zero.');
    return;
  }

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  const debitAccount = await findSingleMatch(Account, debitTerm, waUser, 'account');
  if (!debitAccount) return;

  const creditAccount = await findSingleMatch(Account, creditTerm, waUser, 'account');
  if (!creditAccount) return;

  if (debitAccount._id.equals(creditAccount._id)) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ The debit and credit accounts must be different.');
    return;
  }

  try {
    const entry = await postJournal({
      date: new Date(),
      sourceType: 'MANUAL',
      narration: narration || 'WhatsApp journal entry',
      lines: [
        { account: debitAccount._id, debit: amount, credit: 0, memo: narration || '' },
        { account: creditAccount._id, debit: 0, credit: amount, memo: narration || '' }
      ],
      createdBy: waUser.erpUserId
    });

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Journal entry posted.\n\nEntry #: ${entry.entryNumber}\nDebit: ${debitAccount.name} (${debitAccount.code}) — ${round2(amount)}\nCredit: ${creditAccount.name} (${creditAccount.code}) — ${round2(amount)}`
    );
  } catch (err) {
    console.error('[whatsapp] create journal failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Journal entry could not be posted. Please try again.');
  }
}

async function handleStockAdjustment(waUser, data) {
  const { direction, productTerm, quantity, warehouseTerm, note } = data;

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'inventory.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to adjust stock.");
    return;
  }

  const productDoc = await findSingleMatch(Product, productTerm, waUser, 'product', 'sku');
  if (!productDoc) return;

  const warehouseDoc = await findSingleMatch(Warehouse, warehouseTerm, waUser, 'warehouse', 'code');
  if (!warehouseDoc) return;

  try {
    await withTransaction(() => moveStockWithJournal({
      product: productDoc._id,
      warehouse: warehouseDoc._id,
      direction,
      quantity,
      sourceType: 'ADJUSTMENT',
      sourceId: null,
      note: note || 'WhatsApp stock adjustment',
      createdBy: waUser.erpUserId
    }));

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Stock adjusted.\n\nProduct: ${productDoc.name}\nWarehouse: ${warehouseDoc.name}\n${direction === 'IN' ? 'Increased' : 'Decreased'} by: ${quantity}`
    );
  } catch (err) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ ${err.message || 'Could not adjust stock. Please try again.'}`);
  }
}

/* Defines the recipe a later "produce" command runs against. One BOM per
   finished product — matches bomController's own uniqueness rule, so this
   gives the same "already has a BOM, edit it instead" message the web app
   would (WhatsApp has no edit command for this, only create). */
async function handleCreateBom(waUser, data) {
  const { productTerm, components } = data;

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'inventory.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to define a Bill of Materials.");
    return;
  }

  const productDoc = await findSingleMatch(Product, productTerm, waUser, 'product', 'sku');
  if (!productDoc) return;

  const existing = await BillOfMaterial.findOne({ product: productDoc._id });
  if (existing) {
    await sendWhatsAppMessage(waUser.phoneNumber, `⚠️ ${productDoc.name} already has a Bill of Materials. Edit it from the ERP's Assembly screen instead of recreating it.`);
    return;
  }

  const resolvedComponents = [];
  for (const c of components) {
    const componentDoc = await findSingleMatch(Product, c.componentTerm, waUser, 'product', 'sku');
    if (!componentDoc) return;
    if (componentDoc._id.equals(productDoc._id)) {
      await sendWhatsAppMessage(waUser.phoneNumber, `❌ ${productDoc.name} cannot be a component of its own Bill of Materials.`);
      return;
    }
    resolvedComponents.push({ component: componentDoc._id, quantity: c.quantity, name: componentDoc.name });
  }

  try {
    await BillOfMaterial.create({
      product: productDoc._id,
      components: resolvedComponents.map(({ component, quantity }) => ({ component, quantity }))
    });

    const list = resolvedComponents.map((c) => `${c.quantity} × ${c.name}`).join('\n');
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Bill of Materials created.\n\nFinished product: ${productDoc.name}\nComponents (per 1 unit):\n${list}\n\nYou can now run "produce <qty> x ${productDoc.name} in <warehouse>".`
    );
  } catch (err) {
    console.error('[whatsapp] create BOM failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Bill of Materials could not be created. Please try again.');
  }
}

/* Production run against an EXISTING Bill of Materials — this command can't
   define a BOM itself (that's component + quantity per component, too much
   structure for a chat message), only run one already set up in the ERP. */
async function handleCreateAssembly(waUser, data) {
  const { quantity, productTerm, warehouseTerm, note } = data;

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'inventory.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to record production.");
    return;
  }

  const productDoc = await findSingleMatch(Product, productTerm, waUser, 'product', 'sku');
  if (!productDoc) return;

  const warehouseDoc = await findSingleMatch(Warehouse, warehouseTerm, waUser, 'warehouse', 'code');
  if (!warehouseDoc) return;

  try {
    const assembly = await withTransaction(() => createAssemblyRun({
      product: productDoc._id,
      warehouse: warehouseDoc._id,
      quantity,
      note,
      userId: waUser.erpUserId
    }));

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Production recorded.\n\nRun #: ${assembly.assemblyNumber}\nProduct: ${productDoc.name}\nWarehouse: ${warehouseDoc.name}\nQuantity produced: ${quantity}\nUnit cost: ${round2(assembly.unitCost)}`
    );
  } catch (err) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ ${err.message || 'Could not record production. Please try again.'}`);
  }
}

async function handleCreateAccount(waUser, data) {
  const { code, name, type } = data;

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to create chart of accounts entries.");
    return;
  }

  const existing = await Account.findOne({ code });
  if (existing) {
    await sendWhatsAppMessage(waUser.phoneNumber, `⚠️ Account code ${code} already exists (${existing.name}).`);
    return;
  }

  const normalBalance = (type === 'ASSET' || type === 'EXPENSE') ? 'debit' : 'credit';

  try {
    const account = await Account.create({ code, name, type, normalBalance });
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Account created.\n\nCode: ${account.code}\nName: ${account.name}\nType: ${account.type}`
    );
  } catch (err) {
    console.error('[whatsapp] create account failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Account could not be created. Please try again.');
  }
}

async function handleCreateBankAccount(waUser, data) {
  const { name, accountNumber, type, openingBalance } = data;

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'banking.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to create bank/cash accounts.");
    return;
  }

  const existing = await BankAccount.findOne({ name: new RegExp(`^${escapeRegex(name)}$`, 'i') });
  if (existing) {
    await sendWhatsAppMessage(waUser.phoneNumber, `⚠️ A bank/cash account named "${existing.name}" already exists.`);
    return;
  }

  try {
    // Auto-create a linked GL account, same convention bankController.createAccount uses.
    const seq = await nextNumber('glAccount', '1' + (type === 'CASH' ? '1' : '0'), 3);
    const glAccount = await Account.create({
      code: `${SYS.BANK_CASH_DEFAULT}-${seq}`,
      name: `${name} (${type === 'CASH' ? 'Cash' : 'Bank'})`,
      type: 'ASSET',
      subType: type === 'CASH' ? 'Cash' : 'Bank',
      normalBalance: 'debit',
      isSystem: true
    });

    const bankAccount = await BankAccount.create({
      name, accountNumber, type, account: glAccount._id, openingBalance: openingBalance || 0
    });

    if (openingBalance) {
      const obe = await getAccountByCode(SYS.OPENING_BALANCE_EQUITY);
      await postJournal({
        sourceType: 'OPENING_BALANCE',
        reference: bankAccount.name,
        narration: `Opening balance for ${bankAccount.name}`,
        lines: openingBalance > 0
          ? [{ account: glAccount._id, debit: openingBalance, credit: 0 }, { account: obe._id, debit: 0, credit: openingBalance }]
          : [{ account: obe._id, debit: -openingBalance, credit: 0 }, { account: glAccount._id, debit: 0, credit: -openingBalance }],
        createdBy: waUser.erpUserId
      });
    }

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ ${type === 'CASH' ? 'Cash' : 'Bank'} account created.\n\nName: ${bankAccount.name}${accountNumber ? `\nAccount #: ${accountNumber}` : ''}${openingBalance ? `\nOpening balance: ${round2(openingBalance)}` : ''}`
    );
  } catch (err) {
    console.error('[whatsapp] create bank account failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Bank account could not be created. Please try again.');
  }
}

async function findBankAccountMatch(term, waUser) {
  return findSingleMatch(BankAccount, term, waUser, 'bank account', 'accountNumber');
}

async function handleBankDeposit(waUser, data) {
  const { amount, bankTerm, contraTerm, note } = data;

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'banking.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to record bank transactions.");
    return;
  }

  const bank = await findBankAccountMatch(bankTerm, waUser);
  if (!bank) return;
  const contra = await findSingleMatch(Account, contraTerm, waUser, 'account');
  if (!contra) return;

  await postBankTransaction(waUser, { bankAccount: bank, type: 'DEPOSIT', amount, contraAccount: contra, notes: note });
}

async function handleBankWithdrawal(waUser, data) {
  const { amount, bankTerm, contraTerm, note } = data;

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'banking.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to record bank transactions.");
    return;
  }

  const bank = await findBankAccountMatch(bankTerm, waUser);
  if (!bank) return;
  const contra = await findSingleMatch(Account, contraTerm, waUser, 'account');
  if (!contra) return;

  await postBankTransaction(waUser, { bankAccount: bank, type: 'WITHDRAWAL', amount, contraAccount: contra, notes: note });
}

async function handleBankTransfer(waUser, data) {
  const { amount, fromBankTerm, toBankTerm, note } = data;

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'banking.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to record bank transactions.");
    return;
  }

  const fromBank = await findBankAccountMatch(fromBankTerm, waUser);
  if (!fromBank) return;
  const toBank = await findBankAccountMatch(toBankTerm, waUser);
  if (!toBank) return;
  if (fromBank._id.equals(toBank._id)) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Cannot transfer a bank account to itself.');
    return;
  }

  await postBankTransaction(waUser, { bankAccount: fromBank, type: 'TRANSFER', amount, toBankAccount: toBank, notes: note });
}

/* Shared posting for deposit/withdrawal/transfer — mirrors bankController.createTransaction's
   line-building exactly, just fed already-resolved documents instead of raw ids from a request body. */
async function postBankTransaction(waUser, { bankAccount, type, amount, contraAccount, toBankAccount, notes }) {
  let lines;
  if (type === 'DEPOSIT') {
    lines = [
      { account: bankAccount.account, debit: amount, credit: 0 },
      { account: contraAccount._id, debit: 0, credit: amount }
    ];
  } else if (type === 'WITHDRAWAL') {
    lines = [
      { account: contraAccount._id, debit: amount, credit: 0 },
      { account: bankAccount.account, debit: 0, credit: amount }
    ];
  } else {
    lines = [
      { account: toBankAccount.account, debit: amount, credit: 0 },
      { account: bankAccount.account, debit: 0, credit: amount }
    ];
  }

  try {
    const entry = await postJournal({
      date: new Date(),
      sourceType: 'BANK_TRANSFER',
      narration: notes || `${type} on ${bankAccount.name}`,
      lines,
      createdBy: waUser.erpUserId
    });

    const txn = await BankTransaction.create({
      bankAccount: bankAccount._id,
      type,
      amount,
      contraAccount: contraAccount?._id || null,
      toBankAccount: toBankAccount?._id || null,
      notes,
      journalEntry: entry._id,
      createdBy: waUser.erpUserId
    });
    entry.sourceId = txn._id;
    await entry.save();

    const detail = type === 'TRANSFER'
      ? `${bankAccount.name} → ${toBankAccount.name}`
      : `${bankAccount.name} ${type === 'DEPOSIT' ? 'from' : 'for'} ${contraAccount.name}`;

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ ${capitalize(type.toLowerCase())} recorded.\n\n${detail}\nAmount: ${round2(amount)}`
    );
  } catch (err) {
    console.error('[whatsapp] bank transaction failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ ${err.message || 'Could not record the bank transaction. Please try again.'}`);
  }
}

/*
  Resolves a "for <ref>[: <amt>], ..." allocation list into real
  {invoice/bill, amount} pairs. A single reference with no amount defaults
  to "pay off as much of it as this receipt/payment covers" — min(the total
  amount, what's still owed). More than one reference must each carry an
  explicit amount, since there's no other sane way to split a lump sum.
  Returns { allocations, error } — error is a user-facing string, never both set.
*/
async function resolveAllocations(allocations, { total, Model, label, codeField, waUser }) {
  if (!allocations) return { allocations: [] };

  const resolved = [];
  for (const a of allocations) {
    const doc = await findSingleMatch(Model, a.refTerm, waUser, label, codeField);
    if (!doc) return { error: '__handled__' }; // findSingleMatch already messaged the user
    resolved.push({ doc, amount: a.amount });
  }

  if (resolved.length > 1 && resolved.some((r) => r.amount == null)) {
    return { error: `Allocating across more than one ${label} needs an explicit amount for each, e.g. "... for A: 1000, B: 2000".` };
  }

  if (resolved.length === 1 && resolved[0].amount == null) {
    const doc = resolved[0].doc;
    const remaining = round2(doc.grandTotal - doc.amountPaid);
    resolved[0].amount = round2(Math.min(total, remaining));
  }

  return { allocations: resolved };
}

async function handleCreateReceipt(waUser, data) {
  const { amount, customerTerm, bankTerm, allocations } = data;

  if (!(amount > 0)) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Amount must be greater than zero.');
    return;
  }

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'sales.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to record receipts.");
    return;
  }

  const customerDoc = await findSingleMatch(Customer, customerTerm, waUser, 'customer');
  if (!customerDoc) return;

  const bank = await findBankAccountMatch(bankTerm, waUser);
  if (!bank) return;

  const { allocations: resolved, error } = await resolveAllocations(allocations, {
    total: amount, Model: Invoice, label: 'invoice', codeField: 'invoiceNumber', waUser
  });
  if (error) {
    if (error !== '__handled__') await sendWhatsAppMessage(waUser.phoneNumber, `❌ ${error}`);
    return;
  }

  const allocatedTotal = round2(resolved.reduce((s, a) => s + a.amount, 0));
  if (allocatedTotal > round2(amount)) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Allocated amount cannot exceed the receipt amount.');
    return;
  }
  for (const a of resolved) {
    if (!['POSTED', 'PARTIALLY_PAID'].includes(a.doc.status)) {
      await sendWhatsAppMessage(waUser.phoneNumber, `❌ Cannot allocate to invoice ${a.doc.invoiceNumber} — it is ${a.doc.status.toLowerCase().replace('_', ' ')}, not posted.`);
      return;
    }
    const remaining = round2(a.doc.grandTotal - a.doc.amountPaid);
    if (round2(a.amount) > remaining) {
      await sendWhatsAppMessage(waUser.phoneNumber, `❌ Allocation of ${round2(a.amount)} to invoice ${a.doc.invoiceNumber} exceeds its remaining balance of ${remaining}.`);
      return;
    }
  }

  try {
    const ar = await getAccountByCode(SYS.ACCOUNTS_RECEIVABLE);
    const receiptNumber = await nextNumber('receipt', 'RCPT');

    const entry = await postJournal({
      date: new Date(),
      sourceType: 'RECEIPT',
      reference: receiptNumber,
      narration: `Receipt from ${customerDoc.name}`,
      lines: [
        { account: bank.account, debit: amount, credit: 0, memo: `Receipt ${receiptNumber}` },
        { account: ar._id, debit: 0, credit: amount, memo: `Receipt ${receiptNumber}` }
      ],
      createdBy: waUser.erpUserId
    });

    const receipt = await Receipt.create({
      receiptNumber,
      customer: customerDoc._id,
      bankAccount: bank._id,
      amount,
      reference: receiptNumber,
      allocations: resolved.map((a) => ({ invoice: a.doc._id, amount: a.amount })),
      journalEntry: entry._id,
      createdBy: waUser.erpUserId
    });
    entry.sourceId = receipt._id;
    await entry.save();

    for (const a of resolved) {
      a.doc.amountPaid = round2(a.doc.amountPaid + a.amount);
      a.doc.status = a.doc.amountPaid >= a.doc.grandTotal ? 'PAID' : 'PARTIALLY_PAID';
      await a.doc.save();
    }

    const allocLines = resolved.length
      ? resolved.map((a) => `${a.doc.invoiceNumber}: ${round2(a.amount)}`).join('\n')
      : 'Unallocated — applied to the customer\'s account balance.';

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Receipt recorded.\n\nReceipt #: ${receipt.receiptNumber}\nCustomer: ${customerDoc.name}\nBank: ${bank.name}\nAmount: ${round2(amount)}\n\n${allocLines}`
    );
  } catch (err) {
    console.error('[whatsapp] create receipt failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Receipt could not be recorded. Please try again.');
  }
}

async function handleCreatePayment(waUser, data) {
  const { amount, supplierTerm, bankTerm, allocations } = data;

  if (!(amount > 0)) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Amount must be greater than zero.');
    return;
  }

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'purchases.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to record payments.");
    return;
  }

  const supplierDoc = await findSingleMatch(Supplier, supplierTerm, waUser, 'supplier');
  if (!supplierDoc) return;

  const bank = await findBankAccountMatch(bankTerm, waUser);
  if (!bank) return;

  const { allocations: resolved, error } = await resolveAllocations(allocations, {
    total: amount, Model: Bill, label: 'bill', codeField: 'billNumber', waUser
  });
  if (error) {
    if (error !== '__handled__') await sendWhatsAppMessage(waUser.phoneNumber, `❌ ${error}`);
    return;
  }

  const allocatedTotal = round2(resolved.reduce((s, a) => s + a.amount, 0));
  if (allocatedTotal > round2(amount)) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Allocated amount cannot exceed the payment amount.');
    return;
  }
  for (const a of resolved) {
    if (!['POSTED', 'PARTIALLY_PAID'].includes(a.doc.status)) {
      await sendWhatsAppMessage(waUser.phoneNumber, `❌ Cannot allocate to bill ${a.doc.billNumber} — it is ${a.doc.status.toLowerCase().replace('_', ' ')}, not posted.`);
      return;
    }
    const remaining = round2(a.doc.grandTotal - a.doc.amountPaid);
    if (round2(a.amount) > remaining) {
      await sendWhatsAppMessage(waUser.phoneNumber, `❌ Allocation of ${round2(a.amount)} to bill ${a.doc.billNumber} exceeds its remaining balance of ${remaining}.`);
      return;
    }
  }

  try {
    const ap = await getAccountByCode(SYS.ACCOUNTS_PAYABLE);
    const paymentNumber = await nextNumber('payment', 'PMT');

    const entry = await postJournal({
      date: new Date(),
      sourceType: 'PAYMENT',
      reference: paymentNumber,
      narration: `Payment to ${supplierDoc.name}`,
      lines: [
        { account: ap._id, debit: amount, credit: 0, memo: `Payment ${paymentNumber}` },
        { account: bank.account, debit: 0, credit: amount, memo: `Payment ${paymentNumber}` }
      ],
      createdBy: waUser.erpUserId
    });

    const payment = await Payment.create({
      paymentNumber,
      supplier: supplierDoc._id,
      bankAccount: bank._id,
      amount,
      reference: paymentNumber,
      allocations: resolved.map((a) => ({ bill: a.doc._id, amount: a.amount })),
      journalEntry: entry._id,
      createdBy: waUser.erpUserId
    });
    entry.sourceId = payment._id;
    await entry.save();

    for (const a of resolved) {
      a.doc.amountPaid = round2(a.doc.amountPaid + a.amount);
      a.doc.status = a.doc.amountPaid >= a.doc.grandTotal ? 'PAID' : 'PARTIALLY_PAID';
      await a.doc.save();
    }

    const allocLines = resolved.length
      ? resolved.map((a) => `${a.doc.billNumber}: ${round2(a.amount)}`).join('\n')
      : 'Unallocated — applied to the supplier\'s account balance.';

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Payment recorded.\n\nPayment #: ${payment.paymentNumber}\nSupplier: ${supplierDoc.name}\nBank: ${bank.name}\nAmount: ${round2(amount)}\n\n${allocLines}`
    );
  } catch (err) {
    console.error('[whatsapp] create payment failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Payment could not be recorded. Please try again.');
  }
}

async function handleUpdateRecord(waUser, data) {
  const { entityType, code, field, value } = data;
  const config = ENTITY_CONFIG[entityType];

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, config.permission)) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ You don't have permission to update ${config.label}s.`);
    return;
  }

  const record = await findByCode(entityType, code);
  if (!record) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ No ${config.label} found with ID ${code}.`);
    return;
  }

  if (entityType === 'ORDER' && ['INVOICED', 'CANCELLED'].includes(record.status)) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ ${record.orderNumber} is ${record.status.toLowerCase()} and can no longer be edited.`);
    return;
  }

  try {
    if (field === 'dueDate') {
      const parsed = new Date(value);
      if (Number.isNaN(parsed.getTime())) {
        await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not understand that date. Use YYYY-MM-DD.');
        return;
      }
      record.dueDate = parsed;
    } else {
      record[field] = value;
    }
    await record.save();
    const displayCode = record.code || record.orderNumber;
    const displayValue = field === 'dueDate' ? record.dueDate.toISOString().slice(0, 10) : record[field];
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Updated.\n\n${displayCode} — ${field}: ${displayValue}`
    );
  } catch (err) {
    console.error('[whatsapp] update record failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not update the record. Please try again.');
  }
}

/* Delete is destructive, so this only checks permission + existence and then
   parks the request behind a YES/NO confirmation — nothing is removed here. */
async function handleDeleteRecord(waUser, data) {
  const { entityType, code } = data;
  const config = ENTITY_CONFIG[entityType];

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, config.permission)) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ You don't have permission to delete ${config.label}s.`);
    return;
  }

  const record = await findByCode(entityType, code);
  if (!record) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ No ${config.label} found with ID ${code}.`);
    return;
  }

  const displayCode = record.code || record.orderNumber;
  waUser.pendingConfirmation = { action: 'DELETE_RECORD', entityType, code: displayCode };
  await waUser.save();
  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `⚠️ Are you sure you want to delete ${config.label} ${displayCode}${record.name ? ` (${record.name})` : ''}?\n\nReply YES to confirm or NO to cancel.`
  );
}

async function handleDeleteConfirmation(waUser, text) {
  const answer = text.trim().toLowerCase();
  const { entityType, code } = waUser.pendingConfirmation;

  if (answer === 'yes' || answer === 'y') {
    waUser.pendingConfirmation = NO_PENDING_CONFIRMATION;
    await waUser.save();
    await performDelete(waUser, entityType, code);
    return;
  }

  if (answer === 'no' || answer === 'n' || answer === 'cancel') {
    waUser.pendingConfirmation = NO_PENDING_CONFIRMATION;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. Nothing was deleted.');
    return;
  }

  await sendWhatsAppMessage(waUser.phoneNumber, `Please reply YES to delete ${code}, or NO to cancel.`);
}

async function performDelete(waUser, entityType, code) {
  const config = ENTITY_CONFIG[entityType];

  const record = await findByCode(entityType, code);
  if (!record) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ No ${config.label} found with ID ${code}.`);
    return;
  }

  const blockedReason = await config.checkDeleteBlocked(record);
  if (blockedReason) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ Cannot delete ${code} — ${blockedReason}.`);
    return;
  }

  await config.Model.findByIdAndDelete(record._id);
  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `✅ ${capitalize(config.label)} ${code}${record.name ? ` (${record.name})` : ''} deleted.`
  );
}

async function handleConvertOrder(waUser, data) {
  const { code } = data;

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'sales.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to convert orders to invoices.");
    return;
  }

  const order = await Order.findOne({ orderNumber: new RegExp(`^${escapeRegex(code)}$`, 'i') }).populate('customer');
  if (!order) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ No order found with ID ${code}.`);
    return;
  }
  if (order.invoice) {
    await sendWhatsAppMessage(waUser.phoneNumber, `⚠️ ${order.orderNumber} already has an invoice.`);
    return;
  }

  try {
    const invoice = await Invoice.create({
      invoiceNumber: await nextNumber('invoice', 'INV'),
      customer: order.customer._id,
      date: order.date,
      dueDate: order.dueDate,
      items: order.items.map((item) => ({
        product: item.product,
        description: item.description,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        taxRate: item.taxRate,
        discountRate: item.discountRate,
        warehouse: item.warehouse,
        lineTotal: item.lineTotal
      })),
      subTotal: order.subTotal,
      taxTotal: order.taxTotal,
      grandTotal: order.grandTotal,
      roundOff: order.roundOff || 0,
      status: 'DRAFT',
      notes: order.notes,
      createdBy: waUser.erpUserId
    });

    order.invoice = invoice._id;
    order.amountInvoiced = order.grandTotal;
    order.status = 'INVOICED';
    await order.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Invoice created from ${order.orderNumber}.\n\nInvoice #: ${invoice.invoiceNumber}\nCustomer: ${order.customer.name}\nTotal: ${invoice.grandTotal}\n\nIt's saved as a draft — post it from the ERP when ready.`
    );
  } catch (err) {
    console.error('[whatsapp] convert order to invoice failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not create the invoice. Please try again.');
  }
}

async function handleConvertPurchaseOrder(waUser, data) {
  const { code } = data;

  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'purchases.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to convert purchase orders to bills.");
    return;
  }

  const po = await PurchaseOrder.findOne({ poNumber: new RegExp(`^${escapeRegex(code)}$`, 'i') }).populate('supplier');
  if (!po) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ No purchase order found with ID ${code}.`);
    return;
  }
  if (po.bill) {
    await sendWhatsAppMessage(waUser.phoneNumber, `⚠️ ${po.poNumber} already has a bill.`);
    return;
  }

  try {
    const bill = await Bill.create({
      billNumber: await nextNumber('bill', 'BILL'),
      supplier: po.supplier._id,
      date: po.date,
      dueDate: po.dueDate,
      items: po.items.map((item) => ({
        product: item.product,
        description: item.description,
        quantity: item.quantity,
        unitCost: item.unitCost,
        taxRate: item.taxRate,
        discountRate: item.discountRate,
        warehouse: item.warehouse,
        lineTotal: item.lineTotal
      })),
      subTotal: po.subTotal,
      taxTotal: po.taxTotal,
      grandTotal: po.grandTotal,
      roundOff: po.roundOff || 0,
      status: 'DRAFT',
      notes: po.notes,
      createdBy: waUser.erpUserId
    });

    po.bill = bill._id;
    po.amountBilled = po.grandTotal;
    po.status = 'BILLED';
    await po.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Bill created from ${po.poNumber}.\n\nBill #: ${bill.billNumber}\nSupplier: ${po.supplier.name}\nTotal: ${bill.grandTotal}\n\nIt's saved as a draft — post it from the ERP when ready.`
    );
  } catch (err) {
    console.error('[whatsapp] convert purchase order to bill failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not create the bill. Please try again.');
  }
}

/* Quick balance lookup, gated by the same view permission the web app's
   customer/supplier list uses — this isn't a "report" so much as looking up
   one record's own running balance. */
async function handleReportBalance(waUser, data) {
  const { entityType, code } = data;
  const isCustomer = entityType === 'CUSTOMER';

  const permissions = await getPermissions(waUser);
  const required = isCustomer ? ['sales.view', 'sales.manage'] : ['purchases.view', 'purchases.manage'];
  if (!hasPermission(permissions, required)) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ You don't have permission to view ${isCustomer ? 'customer' : 'supplier'} balances.`);
    return;
  }

  const record = await findByCode(entityType, code);
  if (!record) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ No ${isCustomer ? 'customer' : 'supplier'} found with ID ${code}.`);
    return;
  }

  const ledgerRows = isCustomer
    ? await buildCustomerLedger({ customerId: record._id })
    : await buildSupplierLedger({ supplierId: record._id });
  const ledger = ledgerRows[0];
  const balance = fmt(ledger?.closingBalance || 0);

  const textBody = `💰 ${record.name} (${record.code})\n\nCurrent balance: ${balance}`;
  const spec = {
    title: `${record.name} — Balance`,
    subtitle: `${record.code} · as of ${humanDate(new Date())}`,
    sections: [{ lines: [`Current balance: ${balance}`] }]
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesPL(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesProfitLoss({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Profit & Loss*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netSale || 0)}\n` +
    `COGS: ${fmt(s.cogs || 0)}\n` +
    `Gross Profit: *${fmt(s.grossProfit || 0)}* (${s.marginPct || 0}%)`;

  const spec = {
    title: 'Sales Profit & Loss',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netSale || 0)}`,
          `COGS: ${fmt(s.cogs || 0)}`,
          `Gross Profit: ${fmt(s.grossProfit || 0)} (${s.marginPct || 0}%)`
        ]
      },
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.netSale),
              fmt(p.cogs),
              fmt(p.grossProfit),
              `${p.marginPct}%`
            ])
          }
        : null,
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.netSale),
              fmt(c.cogs),
              fmt(c.grossProfit),
              `${c.marginPct}%`
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Summary*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Sales Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.grandTotal),
              fmt(c.amountPaid),
              fmt(c.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Price', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgPrice),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportPurchaseSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computePurchaseSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Purchase Summary*\n${range}\n\n` +
    `Bills: ${s.billCount || 0}\n` +
    `Net Purchases: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Purchase Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Bills: ${s.billCount || 0}`,
          `Net Purchases: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.supplierRows?.length
        ? {
            heading: 'By Supplier',
            columns: ['Supplier', 'Bills', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.supplierRows.map((sup) => [
              sup.supplierName || '',
              sup.billCount,
              fmt(sup.grandTotal),
              fmt(sup.amountPaid),
              fmt(sup.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Cost', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgCost),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

function buildScreenshotNarration(extracted, partyLabel, caption) {
  const parts = [];
  if (caption) parts.push(caption.trim());
  else if (extracted.purpose) parts.push(extracted.purpose);

  if (partyLabel) parts.push(partyLabel);
  else if (extracted.direction === 'OUT' && extracted.receiverTitle) parts.push(`To: ${extracted.receiverTitle}`);
  else if (extracted.direction === 'IN' && extracted.senderTitle) parts.push(`From: ${extracted.senderTitle}`);

  if (extracted.reference) parts.push(`Ref: ${extracted.reference}`);
  return parts.join(' | ') || 'WhatsApp bank payment screenshot';
}

async function handlePaymentScreenshot(waUser, mediaId, caption) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  const media = await downloadWhatsAppMedia(mediaId);
  if (!media.ok) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ Could not download screenshot: ${media.error}`);
    return;
  }

  let extracted;
  try {
    extracted = await extractPaymentFromScreenshot(media.buffer, media.mimeType, caption);
  } catch (err) {
    console.error('[whatsapp] screenshot parse failed:', err);
    if (err.code === 'MISSING_API_KEY') {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '⚠️ Gemini API key is not set yet. Please add GEMINI_API_KEY in backend/.env to read screenshots.'
      );
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not read payment details from this screenshot. Please try a clearer image.');
    return;
  }

  if (!extracted.isPaymentScreenshot || !(extracted.amount > 0)) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      '❌ No valid bank payment amount was found in this image. Please send a clear bank transfer screenshot.'
    );
    return;
  }

  const matched = await matchAccountsForScreenshot(extracted, caption);

  if (matched.allBankAccounts.length === 0) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ No active Bank/Cash accounts exist in the ERP yet. Please create one first.');
    return;
  }

  const pending = {
    step: null,
    amount: extracted.amount,
    date: extracted.date || new Date().toISOString().slice(0, 10),
    direction: matched.direction,
    reference: extracted.reference || '',
    narration: buildScreenshotNarration(
      { ...extracted, direction: matched.direction },
      matched.matchedPartyLabel,
      caption
    ),
    bankAccountId: matched.bankAccount ? String(matched.bankAccount._id) : null,
    bankGlAccountId: matched.bankAccount?.account ? String(matched.bankAccount.account._id) : null,
    bankLabel: matched.bankAccount
      ? `${matched.bankAccount.name}${matched.bankAccount.account?.code ? ` (${matched.bankAccount.account.code})` : ''}`
      : '',
    contraAccountId: matched.contraAccount ? String(matched.contraAccount._id) : null,
    contraLabel: matched.contraAccount ? `${matched.contraAccount.name} (${matched.contraAccount.code})` : '',
    partyLabel: matched.matchedPartyLabel || ''
  };

  await advanceScreenshotFlow(waUser, pending);
}

async function advanceScreenshotFlow(waUser, pending) {
  if (pending.direction !== 'IN' && pending.direction !== 'OUT') {
    pending.step = 'NEED_DIRECTION';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read*\nAmount: ${fmt(pending.amount)}\nDate: ${pending.date}${pending.reference ? `\nRef: ${pending.reference}` : ''}\n\n` +
        'Is this money *IN* (received) or *OUT* (paid)?\nReply *IN*, *OUT*, or *CANCEL*.'
    );
    return;
  }

  if (!pending.bankGlAccountId) {
    const bankAccounts = await BankAccount.find({ isActive: true }).populate('account').sort({ name: 1 });
    pending.step = 'NEED_BANK';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    const listText = bankAccounts
      .map((b, idx) => `${idx + 1}. ${b.name}${b.bankName ? ` (${b.bankName})` : ''}`)
      .join('\n');

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        `Bank account auto-detect nahi ho saka. Yeh kis bank account se hai?\n${listText}\n\n` +
        'Reply with the number or bank name (or *CANCEL*).'
    );
    return;
  }

  if (!pending.contraAccountId) {
    pending.step = 'NEED_CONTRA';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Bank: ${pending.bankLabel}\n` +
        `Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        'Yeh kis account se hogi? (Account name, code, customer, ya supplier ka naam likhein — ya *LIST* likhein accounts dekhne ke liye, ya *CANCEL*)'
    );
    return;
  }

  pending.step = 'CONFIRM';
  waUser.pendingScreenshot = pending;
  waUser.markModified('pendingScreenshot');
  await waUser.save();

  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `📝 *Confirm Journal Entry*\n\n` +
      `Debit: ${debitLabel} — ${fmt(pending.amount)}\n` +
      `Credit: ${creditLabel} — ${fmt(pending.amount)}\n` +
      `Date: ${pending.date}\n` +
      `${pending.reference ? `Ref: ${pending.reference}\n` : ''}` +
      `Narration: ${pending.narration}\n\n` +
      'Reply *YES* to post or *NO* to cancel.'
  );
}

async function handlePendingScreenshotReply(waUser, text) {
  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();
  const pending = { ...waUser.pendingScreenshot };

  if (lower === 'cancel' || (pending.step !== 'CONFIRM' && lower === 'no')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
    return;
  }

  if (pending.step === 'NEED_DIRECTION') {
    if (lower === 'in' || lower === 'received' || lower === 'deposit') {
      pending.direction = 'IN';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    if (lower === 'out' || lower === 'paid' || lower === 'sent' || lower === 'payment') {
      pending.direction = 'OUT';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *IN*, *OUT*, or *CANCEL*.');
    return;
  }

  if (pending.step === 'NEED_BANK') {
    const bankAcc = await resolveBankAccountReply(trimmed);
    if (!bankAcc || !bankAcc.account) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Bank account not matched. Please reply with the number or exact name (or *CANCEL*).');
      return;
    }
    pending.bankAccountId = String(bankAcc._id);
    pending.bankGlAccountId = String(bankAcc.account._id);
    pending.bankLabel = `${bankAcc.name}${bankAcc.account.code ? ` (${bankAcc.account.code})` : ''}`;
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'NEED_CONTRA') {
    if (lower === 'list') {
      const accounts = await Account.find({ isActive: true }).sort({ code: 1 }).limit(30).lean();
      const lines = accounts.map((a) => `• ${a.code} — ${a.name}`).join('\n');
      await sendWhatsAppMessage(waUser.phoneNumber, `📋 *Accounts:*\n${lines}\n\nReply with account code or name (or *CANCEL*).`);
      return;
    }

    const resolved = await resolveContraAccountReply(trimmed, pending.direction);
    if (!resolved) {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '❌ Account not found or ambiguous. Reply with exact account code/name, *LIST*, or *CANCEL*.'
      );
      return;
    }

    if (String(resolved.account._id) === String(pending.bankGlAccountId)) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Contra account cannot be the same as the bank account.');
      return;
    }

    pending.contraAccountId = String(resolved.account._id);
    pending.contraLabel = `${resolved.account.name} (${resolved.account.code})`;
    if (resolved.partyLabel) {
      pending.narration = `${resolved.partyLabel} | ${pending.narration}`;
    }
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'CONFIRM') {
    if (lower === 'yes' || lower === 'y') {
      await postScreenshotJournal(waUser, pending);
      return;
    }
    if (lower === 'no' || lower === 'n') {
      waUser.pendingScreenshot = null;
      await waUser.save();
      await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to post the journal entry, or *NO* to cancel.');
  }
}

async function postScreenshotJournal(waUser, pending) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  // Atomically claim & clear pendingScreenshot so a rapid double "YES" cannot post twice.
  const claimed = await WhatsAppUser.findOneAndUpdate(
    { _id: waUser._id, 'pendingScreenshot.step': 'CONFIRM' },
    { $set: { pendingScreenshot: null } },
    { new: false }
  );
  if (!claimed) {
    return;
  }
  waUser.pendingScreenshot = null;

  const debitAccountId = pending.direction === 'IN' ? pending.bankGlAccountId : pending.contraAccountId;
  const creditAccountId = pending.direction === 'IN' ? pending.contraAccountId : pending.bankGlAccountId;
  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  try {
    const entry = await withTransaction(async () => {
      return postJournal({
        date: pending.date ? new Date(pending.date) : new Date(),
        sourceType: 'MANUAL',
        reference: pending.reference || '',
        narration: pending.narration || 'WhatsApp bank payment screenshot',
        lines: [
          { account: debitAccountId, debit: pending.amount, credit: 0, memo: pending.narration || '' },
          { account: creditAccountId, debit: 0, credit: pending.amount, memo: pending.narration || '' }
        ],
        createdBy: waUser.erpUserId
      });
    });

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Journal entry posted.\n\nEntry #: ${entry.entryNumber}\nDebit: ${debitLabel} — ${fmt(pending.amount)}\nCredit: ${creditLabel} — ${fmt(pending.amount)}`
    );
  } catch (err) {
    console.error('[whatsapp] screenshot journal post failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Journal entry could not be posted. Please try again.');
  }
}

async function handleAiCommandFallback(waUser, rawText) {
  let aiResult = null;
  try {
    aiResult = await interpretNaturalLanguageCommand(rawText);
  } catch (err) {
    console.error('[whatsapp] AI fallback parse failed:', err);
    return false;
  }

  if (!aiResult?.commandText) return false;

  const parsedCommand = parseCommand(aiResult.commandText);
  if (!parsedCommand || parsedCommand.action === 'LOGOUT') return false;

  if (isReadOnlyAction(parsedCommand.action)) {
    await dispatchLine(waUser, parsedCommand, aiResult.commandText, { skipAiFallback: true });
    return true;
  }

  waUser.pendingAiCommand = {
    commandText: aiResult.commandText,
    summary: aiResult.summary || aiResult.commandText
  };
  waUser.markModified('pendingAiCommand');
  await waUser.save();

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `🤖 *Samjha gaya command:*\n${aiResult.summary}\n\n` +
      `Command: \`${aiResult.commandText}\`\n\n` +
      'Kya main yeh execute kar doon? Reply *YES* ya *NO*.'
  );
  return true;
}

async function handlePendingAiCommandConfirmation(waUser, text) {
  const answer = String(text || '').trim().toLowerCase();

  if (answer === 'yes' || answer === 'y') {
    const claimed = await WhatsAppUser.findOneAndUpdate(
      { _id: waUser._id, pendingAiCommand: { $ne: null } },
      { $set: { pendingAiCommand: null } },
      { new: false }
    );
    const pending = claimed?.pendingAiCommand;
    waUser.pendingAiCommand = null;

    if (!pending?.commandText) return;

    const parsedCommand = parseCommand(pending.commandText);
    if (!parsedCommand) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not execute interpreted command. Please try rephrasing.');
      return;
    }

    await dispatchLine(waUser, parsedCommand, pending.commandText, { skipAiFallback: true });
    return;
  }

  if (answer === 'no' || answer === 'n' || answer === 'cancel') {
    waUser.pendingAiCommand = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. Nothing was changed.');
    return;
  }

  await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to execute, or *NO* to cancel.');
}

/*
  Looks a single name/code up across both Customer and Supplier (a plain
  ledger request doesn't say which side of the books it's on), using the
  same code -> exact name -> partial name tiers as findSingleMatch. Returns
  { type, doc }, { ambiguous: [...] }, or null — never messages the user
  itself, since the caller may want to retry via extractPartiesFromBlob
  before giving up.
*/
async function findLedgerParty(rawName, canViewCustomers, canViewSuppliers) {
  const trimmed = rawName.trim();
  const codeRe = new RegExp(`^${escapeRegex(trimmed)}$`, 'i');

  const byCode = [];
  if (canViewCustomers) {
    const doc = await Customer.findOne({ code: codeRe });
    if (doc) byCode.push({ type: 'CUSTOMER', doc });
  }
  if (canViewSuppliers) {
    const doc = await Supplier.findOne({ code: codeRe });
    if (doc) byCode.push({ type: 'SUPPLIER', doc });
  }
  if (byCode.length === 1) return byCode[0];
  if (byCode.length > 1) return { ambiguous: byCode };

  for (const tier of [codeRe, new RegExp(escapeRegex(trimmed), 'i')]) {
    const candidates = [];
    if (canViewCustomers) {
      const docs = await Customer.find({ name: tier }).limit(6);
      candidates.push(...docs.map((doc) => ({ type: 'CUSTOMER', doc })));
    }
    if (canViewSuppliers) {
      const docs = await Supplier.find({ name: tier }).limit(6);
      candidates.push(...docs.map((doc) => ({ type: 'SUPPLIER', doc })));
    }
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) return { ambiguous: candidates };
  }

  return null;
}

/*
  Fallback for when several party names are typed back-to-back with no comma
  between them ("Ali Traders Sara Enterprises Bilal Khan ledger...") — common
  on WhatsApp since punctuation is easy to skip. Scans known customer/supplier
  names (longest first, so "Ali Traders" wins over a coincidental shorter
  match) and greedily consumes matches out of the blob.
*/
async function extractPartiesFromBlob(blob, canViewCustomers, canViewSuppliers) {
  const candidates = [];
  if (canViewCustomers) {
    const docs = await Customer.find({}, 'name code').lean();
    candidates.push(...docs.map((doc) => ({ type: 'CUSTOMER', doc })));
  }
  if (canViewSuppliers) {
    const docs = await Supplier.find({}, 'name code').lean();
    candidates.push(...docs.map((doc) => ({ type: 'SUPPLIER', doc })));
  }

  const lowerBlob = blob.toLowerCase();
  let remaining = lowerBlob;
  const matched = [];
  const byLength = candidates
    .filter((c) => c.doc.name && c.doc.name.trim())
    .sort((a, b) => b.doc.name.length - a.doc.name.length);

  for (const c of byLength) {
    const needle = c.doc.name.toLowerCase();
    if (remaining.includes(needle)) {
      matched.push(c);
      remaining = remaining.replace(needle, ' ');
    }
  }

  // Matching runs longest-name-first for correctness (so a short name can't
  // shadow a longer one it's a substring of), but that leaves `matched` in
  // an arbitrary order. Re-sort by where each name actually appears in the
  // original text so sections/titles read in the order the user typed them.
  matched.sort((a, b) => lowerBlob.indexOf(a.doc.name.toLowerCase()) - lowerBlob.indexOf(b.doc.name.toLowerCase()));

  return matched;
}

const LEDGER_ENTRY_ICON = { Invoice: '🧾', Bill: '🧾', Receipt: '💵', Payment: '💵' };

/* Chat-friendly text block for one party's ledger: each entry gets its own
   two-line block (date/ref on top, amount/running balance indented below)
   since a single dense line per entry is hard to read on a phone screen. */
function formatLedgerSectionText(row) {
  const party = row.customer || row.supplier;
  const lines = [`👤 *${party.name}* (${party.code})`, `Opening balance: ${fmt(row.openingBalance)}`, ''];

  if (row.entries.length === 0) {
    lines.push('No entries in this period.', '');
  } else {
    for (const e of row.entries) {
      const icon = LEDGER_ENTRY_ICON[e.type] || '•';
      const amount = e.debit ? `Dr ${fmt(e.debit)}` : `Cr ${fmt(e.credit)}`;
      lines.push(`${icon} ${humanDate(e.date)} — ${e.type} ${e.ref}`);
      lines.push(`   ${amount} · Bal ${fmt(e.balance)}`);
    }
    lines.push('');
  }

  lines.push(`Closing balance: *${fmt(row.closingBalance)}*`);
  return lines.join('\n');
}

/* File spec (PDF/Excel) counterpart of formatLedgerSectionText — a proper
   table instead of chat-style lines, since a file isn't constrained by
   phone-screen width the way the text message is. */
function formatLedgerSectionSpec(row) {
  const party = row.customer || row.supplier;
  return {
    heading: `${party.name} (${party.code})`,
    lines: [`Opening balance: ${fmt(row.openingBalance)}`],
    columns: ['Date', 'Type', 'Ref', 'Debit', 'Credit', 'Balance'],
    rows: row.entries.length
      ? row.entries.map((e) => [humanDate(e.date), e.type, e.ref, e.debit ? fmt(e.debit) : '', e.credit ? fmt(e.credit) : '', fmt(e.balance)])
      : [['—', 'No entries in this period.', '', '', '', '']],
    footerLines: [`Closing balance: ${fmt(row.closingBalance)}`]
  };
}

/* Drives the PDF/Excel title (and, via deliverReport's slugify, the
   filename) so a ledger export is identifiable by customer/supplier name
   instead of a generic "ledger.pdf" — e.g. "Ali Traders Ledger" or
   "Ali Traders & 2 more Ledger" once there are more than two parties. */
function ledgerPartyLabel(resolvedRows) {
  const names = resolvedRows.map((r) => (r.customer || r.supplier).name);
  if (names.length === 1) return names[0];
  if (names.length === 2) return names.join(' & ');
  return `${names[0]} & ${names.length - 1} more`;
}

async function handleReportLedger(waUser, data) {
  if (data.dateError) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      '❌ I couldn\'t understand those dates.\n\nUse a format like "20 aug 26" or "2026-08-20".\n\nExample: "Ali Traders ledger from 20 aug 26 to 22 aug 26"'
    );
    return;
  }

  const permissions = await getPermissions(waUser);
  const canViewCustomers = hasPermission(permissions, ['sales.view', 'sales.manage']);
  const canViewSuppliers = hasPermission(permissions, ['purchases.view', 'purchases.manage']);
  if (!canViewCustomers && !canViewSuppliers) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to view ledgers.");
    return;
  }

  let matches;
  if (data.names.length > 1) {
    matches = [];
    for (const rawName of data.names) {
      const result = await findLedgerParty(rawName, canViewCustomers, canViewSuppliers);
      if (!result) {
        await sendWhatsAppMessage(waUser.phoneNumber, `❌ No customer or supplier found matching "${rawName}". Please check the spelling or use the exact name/code.`);
        return;
      }
      if (result.ambiguous) {
        const list = result.ambiguous.map((c) => `• ${c.doc.name} (${c.doc.code})`).join('\n');
        await sendWhatsAppMessage(waUser.phoneNumber, `I found multiple matches for "${rawName}":\n\n${list}\n\nPlease use the exact name or code.`);
        return;
      }
      matches.push(result);
    }
  } else {
    const single = await findLedgerParty(data.names[0], canViewCustomers, canViewSuppliers);
    if (single && single.ambiguous) {
      const list = single.ambiguous.map((c) => `• ${c.doc.name} (${c.doc.code})`).join('\n');
      await sendWhatsAppMessage(waUser.phoneNumber, `I found multiple matches for "${data.names[0]}":\n\n${list}\n\nPlease use the exact name or code.`);
      return;
    }

    if (single) {
      matches = [single];
    } else {
      // No single match for the whole blob — it may be several names typed
      // back-to-back without commas ("Ali Traders Sara Enterprises ledger").
      matches = await extractPartiesFromBlob(data.blob, canViewCustomers, canViewSuppliers);
      if (matches.length === 0) {
        await sendWhatsAppMessage(waUser.phoneNumber, `❌ No customer or supplier found matching "${data.blob}". Please check the spelling, or separate multiple names with commas.`);
        return;
      }
    }
  }

  const customerIds = matches.filter((m) => m.type === 'CUSTOMER').map((m) => m.doc._id);
  const supplierIds = matches.filter((m) => m.type === 'SUPPLIER').map((m) => m.doc._id);

  const customerRows = customerIds.length ? await buildCustomerLedger({ customerId: customerIds, from: data.from, to: data.to }) : [];
  const supplierRows = supplierIds.length ? await buildSupplierLedger({ supplierId: supplierIds, from: data.from, to: data.to }) : [];

  const rowByCustomerId = new Map(customerRows.map((r) => [String(r.customer._id), r]));
  const rowBySupplierId = new Map(supplierRows.map((r) => [String(r.supplier._id), r]));

  const resolvedRows = matches.map(({ type, doc }) => {
    const row = type === 'CUSTOMER' ? rowByCustomerId.get(String(doc._id)) : rowBySupplierId.get(String(doc._id));
    return row || { customer: type === 'CUSTOMER' ? doc : undefined, supplier: type === 'SUPPLIER' ? doc : undefined, openingBalance: 0, entries: [], closingBalance: 0, noActivity: true };
  });

  const dateRange = `${humanDate(data.from)} – ${humanDate(data.to)}`;
  const textBody = `📒 *Ledger* (${dateRange})\n\n${resolvedRows.map(formatLedgerSectionText).join('\n\n')}`;
  const spec = {
    title: `${ledgerPartyLabel(resolvedRows)} Ledger (${dateRange})`,
    subtitle: dateRange,
    sections: resolvedRows.map(formatLedgerSectionSpec)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesPL(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesProfitLoss({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Profit & Loss*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netSale || 0)}\n` +
    `COGS: ${fmt(s.cogs || 0)}\n` +
    `Gross Profit: *${fmt(s.grossProfit || 0)}* (${s.marginPct || 0}%)`;

  const spec = {
    title: 'Sales Profit & Loss',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netSale || 0)}`,
          `COGS: ${fmt(s.cogs || 0)}`,
          `Gross Profit: ${fmt(s.grossProfit || 0)} (${s.marginPct || 0}%)`
        ]
      },
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.netSale),
              fmt(p.cogs),
              fmt(p.grossProfit),
              `${p.marginPct}%`
            ])
          }
        : null,
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.netSale),
              fmt(c.cogs),
              fmt(c.grossProfit),
              `${c.marginPct}%`
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Summary*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Sales Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.grandTotal),
              fmt(c.amountPaid),
              fmt(c.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Price', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgPrice),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportPurchaseSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computePurchaseSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Purchase Summary*\n${range}\n\n` +
    `Bills: ${s.billCount || 0}\n` +
    `Net Purchases: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Purchase Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Bills: ${s.billCount || 0}`,
          `Net Purchases: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.supplierRows?.length
        ? {
            heading: 'By Supplier',
            columns: ['Supplier', 'Bills', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.supplierRows.map((sup) => [
              sup.supplierName || '',
              sup.billCount,
              fmt(sup.grandTotal),
              fmt(sup.amountPaid),
              fmt(sup.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Cost', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgCost),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

function buildScreenshotNarration(extracted, partyLabel, caption) {
  const parts = [];
  if (caption) parts.push(caption.trim());
  else if (extracted.purpose) parts.push(extracted.purpose);

  if (partyLabel) parts.push(partyLabel);
  else if (extracted.direction === 'OUT' && extracted.receiverTitle) parts.push(`To: ${extracted.receiverTitle}`);
  else if (extracted.direction === 'IN' && extracted.senderTitle) parts.push(`From: ${extracted.senderTitle}`);

  if (extracted.reference) parts.push(`Ref: ${extracted.reference}`);
  return parts.join(' | ') || 'WhatsApp bank payment screenshot';
}

async function handlePaymentScreenshot(waUser, mediaId, caption) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  const media = await downloadWhatsAppMedia(mediaId);
  if (!media.ok) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ Could not download screenshot: ${media.error}`);
    return;
  }

  let extracted;
  try {
    extracted = await extractPaymentFromScreenshot(media.buffer, media.mimeType, caption);
  } catch (err) {
    console.error('[whatsapp] screenshot parse failed:', err);
    if (err.code === 'MISSING_API_KEY') {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '⚠️ Gemini API key is not set yet. Please add GEMINI_API_KEY in backend/.env to read screenshots.'
      );
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not read payment details from this screenshot. Please try a clearer image.');
    return;
  }

  if (!extracted.isPaymentScreenshot || !(extracted.amount > 0)) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      '❌ No valid bank payment amount was found in this image. Please send a clear bank transfer screenshot.'
    );
    return;
  }

  const matched = await matchAccountsForScreenshot(extracted, caption);

  if (matched.allBankAccounts.length === 0) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ No active Bank/Cash accounts exist in the ERP yet. Please create one first.');
    return;
  }

  const pending = {
    step: null,
    amount: extracted.amount,
    date: extracted.date || new Date().toISOString().slice(0, 10),
    direction: matched.direction,
    reference: extracted.reference || '',
    narration: buildScreenshotNarration(
      { ...extracted, direction: matched.direction },
      matched.matchedPartyLabel,
      caption
    ),
    bankAccountId: matched.bankAccount ? String(matched.bankAccount._id) : null,
    bankGlAccountId: matched.bankAccount?.account ? String(matched.bankAccount.account._id) : null,
    bankLabel: matched.bankAccount
      ? `${matched.bankAccount.name}${matched.bankAccount.account?.code ? ` (${matched.bankAccount.account.code})` : ''}`
      : '',
    contraAccountId: matched.contraAccount ? String(matched.contraAccount._id) : null,
    contraLabel: matched.contraAccount ? `${matched.contraAccount.name} (${matched.contraAccount.code})` : '',
    partyLabel: matched.matchedPartyLabel || ''
  };

  await advanceScreenshotFlow(waUser, pending);
}

async function advanceScreenshotFlow(waUser, pending) {
  if (pending.direction !== 'IN' && pending.direction !== 'OUT') {
    pending.step = 'NEED_DIRECTION';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read*\nAmount: ${fmt(pending.amount)}\nDate: ${pending.date}${pending.reference ? `\nRef: ${pending.reference}` : ''}\n\n` +
        'Is this money *IN* (received) or *OUT* (paid)?\nReply *IN*, *OUT*, or *CANCEL*.'
    );
    return;
  }

  if (!pending.bankGlAccountId) {
    const bankAccounts = await BankAccount.find({ isActive: true }).populate('account').sort({ name: 1 });
    pending.step = 'NEED_BANK';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    const listText = bankAccounts
      .map((b, idx) => `${idx + 1}. ${b.name}${b.bankName ? ` (${b.bankName})` : ''}`)
      .join('\n');

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        `Bank account auto-detect nahi ho saka. Yeh kis bank account se hai?\n${listText}\n\n` +
        'Reply with the number or bank name (or *CANCEL*).'
    );
    return;
  }

  if (!pending.contraAccountId) {
    pending.step = 'NEED_CONTRA';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Bank: ${pending.bankLabel}\n` +
        `Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        'Yeh kis account se hogi? (Account name, code, customer, ya supplier ka naam likhein — ya *LIST* likhein accounts dekhne ke liye, ya *CANCEL*)'
    );
    return;
  }

  pending.step = 'CONFIRM';
  waUser.pendingScreenshot = pending;
  waUser.markModified('pendingScreenshot');
  await waUser.save();

  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `📝 *Confirm Journal Entry*\n\n` +
      `Debit: ${debitLabel} — ${fmt(pending.amount)}\n` +
      `Credit: ${creditLabel} — ${fmt(pending.amount)}\n` +
      `Date: ${pending.date}\n` +
      `${pending.reference ? `Ref: ${pending.reference}\n` : ''}` +
      `Narration: ${pending.narration}\n\n` +
      'Reply *YES* to post or *NO* to cancel.'
  );
}

async function handlePendingScreenshotReply(waUser, text) {
  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();
  const pending = { ...waUser.pendingScreenshot };

  if (lower === 'cancel' || (pending.step !== 'CONFIRM' && lower === 'no')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
    return;
  }

  if (pending.step === 'NEED_DIRECTION') {
    if (lower === 'in' || lower === 'received' || lower === 'deposit') {
      pending.direction = 'IN';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    if (lower === 'out' || lower === 'paid' || lower === 'sent' || lower === 'payment') {
      pending.direction = 'OUT';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *IN*, *OUT*, or *CANCEL*.');
    return;
  }

  if (pending.step === 'NEED_BANK') {
    const bankAcc = await resolveBankAccountReply(trimmed);
    if (!bankAcc || !bankAcc.account) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Bank account not matched. Please reply with the number or exact name (or *CANCEL*).');
      return;
    }
    pending.bankAccountId = String(bankAcc._id);
    pending.bankGlAccountId = String(bankAcc.account._id);
    pending.bankLabel = `${bankAcc.name}${bankAcc.account.code ? ` (${bankAcc.account.code})` : ''}`;
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'NEED_CONTRA') {
    if (lower === 'list') {
      const accounts = await Account.find({ isActive: true }).sort({ code: 1 }).limit(30).lean();
      const lines = accounts.map((a) => `• ${a.code} — ${a.name}`).join('\n');
      await sendWhatsAppMessage(waUser.phoneNumber, `📋 *Accounts:*\n${lines}\n\nReply with account code or name (or *CANCEL*).`);
      return;
    }

    const resolved = await resolveContraAccountReply(trimmed, pending.direction);
    if (!resolved) {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '❌ Account not found or ambiguous. Reply with exact account code/name, *LIST*, or *CANCEL*.'
      );
      return;
    }

    if (String(resolved.account._id) === String(pending.bankGlAccountId)) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Contra account cannot be the same as the bank account.');
      return;
    }

    pending.contraAccountId = String(resolved.account._id);
    pending.contraLabel = `${resolved.account.name} (${resolved.account.code})`;
    if (resolved.partyLabel) {
      pending.narration = `${resolved.partyLabel} | ${pending.narration}`;
    }
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'CONFIRM') {
    if (lower === 'yes' || lower === 'y') {
      await postScreenshotJournal(waUser, pending);
      return;
    }
    if (lower === 'no' || lower === 'n') {
      waUser.pendingScreenshot = null;
      await waUser.save();
      await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to post the journal entry, or *NO* to cancel.');
  }
}

async function postScreenshotJournal(waUser, pending) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  // Atomically claim & clear pendingScreenshot so a rapid double "YES" cannot post twice.
  const claimed = await WhatsAppUser.findOneAndUpdate(
    { _id: waUser._id, 'pendingScreenshot.step': 'CONFIRM' },
    { $set: { pendingScreenshot: null } },
    { new: false }
  );
  if (!claimed) {
    return;
  }
  waUser.pendingScreenshot = null;

  const debitAccountId = pending.direction === 'IN' ? pending.bankGlAccountId : pending.contraAccountId;
  const creditAccountId = pending.direction === 'IN' ? pending.contraAccountId : pending.bankGlAccountId;
  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  try {
    const entry = await withTransaction(async () => {
      return postJournal({
        date: pending.date ? new Date(pending.date) : new Date(),
        sourceType: 'MANUAL',
        reference: pending.reference || '',
        narration: pending.narration || 'WhatsApp bank payment screenshot',
        lines: [
          { account: debitAccountId, debit: pending.amount, credit: 0, memo: pending.narration || '' },
          { account: creditAccountId, debit: 0, credit: pending.amount, memo: pending.narration || '' }
        ],
        createdBy: waUser.erpUserId
      });
    });

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Journal entry posted.\n\nEntry #: ${entry.entryNumber}\nDebit: ${debitLabel} — ${fmt(pending.amount)}\nCredit: ${creditLabel} — ${fmt(pending.amount)}`
    );
  } catch (err) {
    console.error('[whatsapp] screenshot journal post failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Journal entry could not be posted. Please try again.');
  }
}

async function handleAiCommandFallback(waUser, rawText) {
  let aiResult = null;
  try {
    aiResult = await interpretNaturalLanguageCommand(rawText);
  } catch (err) {
    console.error('[whatsapp] AI fallback parse failed:', err);
    return false;
  }

  if (!aiResult?.commandText) return false;

  const parsedCommand = parseCommand(aiResult.commandText);
  if (!parsedCommand || parsedCommand.action === 'LOGOUT') return false;

  if (isReadOnlyAction(parsedCommand.action)) {
    await dispatchLine(waUser, parsedCommand, aiResult.commandText, { skipAiFallback: true });
    return true;
  }

  waUser.pendingAiCommand = {
    commandText: aiResult.commandText,
    summary: aiResult.summary || aiResult.commandText
  };
  waUser.markModified('pendingAiCommand');
  await waUser.save();

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `🤖 *Samjha gaya command:*\n${aiResult.summary}\n\n` +
      `Command: \`${aiResult.commandText}\`\n\n` +
      'Kya main yeh execute kar doon? Reply *YES* ya *NO*.'
  );
  return true;
}

async function handlePendingAiCommandConfirmation(waUser, text) {
  const answer = String(text || '').trim().toLowerCase();

  if (answer === 'yes' || answer === 'y') {
    const claimed = await WhatsAppUser.findOneAndUpdate(
      { _id: waUser._id, pendingAiCommand: { $ne: null } },
      { $set: { pendingAiCommand: null } },
      { new: false }
    );
    const pending = claimed?.pendingAiCommand;
    waUser.pendingAiCommand = null;

    if (!pending?.commandText) return;

    const parsedCommand = parseCommand(pending.commandText);
    if (!parsedCommand) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not execute interpreted command. Please try rephrasing.');
      return;
    }

    await dispatchLine(waUser, parsedCommand, pending.commandText, { skipAiFallback: true });
    return;
  }

  if (answer === 'no' || answer === 'n' || answer === 'cancel') {
    waUser.pendingAiCommand = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. Nothing was changed.');
    return;
  }

  await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to execute, or *NO* to cancel.');
}

function periodLabel(data) {
  return `${capitalize(data.label)} (${humanDate(data.from)} – ${humanDate(data.to)})`;
}

async function handleReportPL(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeProfitAndLoss({ from: data.from, to: data.to });
  const range = periodLabel(data);

  const textBody =
    `📊 *Profit & Loss*\n${range}\n\n` +
    `Total Income: ${fmt(result.totalIncome)}\n` +
    `Total Expense: ${fmt(result.totalExpense)}\n` +
    `Net Profit: *${fmt(result.netProfit)}*`;

  const spec = {
    title: 'Profit & Loss',
    subtitle: range,
    sections: [
      { lines: [`Total Income: ${fmt(result.totalIncome)}`, `Total Expense: ${fmt(result.totalExpense)}`, `Net Profit: ${fmt(result.netProfit)}`] },
      result.income.length ? { heading: 'Income', columns: ['Code', 'Account', 'Amount'], rows: result.income.map((a) => [a.code, a.name, fmt(a.amount)]) } : null,
      result.expense.length ? { heading: 'Expense', columns: ['Code', 'Account', 'Amount'], rows: result.expense.map((a) => [a.code, a.name, fmt(a.amount)]) } : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesPL(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesProfitLoss({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Profit & Loss*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netSale || 0)}\n` +
    `COGS: ${fmt(s.cogs || 0)}\n` +
    `Gross Profit: *${fmt(s.grossProfit || 0)}* (${s.marginPct || 0}%)`;

  const spec = {
    title: 'Sales Profit & Loss',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netSale || 0)}`,
          `COGS: ${fmt(s.cogs || 0)}`,
          `Gross Profit: ${fmt(s.grossProfit || 0)} (${s.marginPct || 0}%)`
        ]
      },
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.netSale),
              fmt(p.cogs),
              fmt(p.grossProfit),
              `${p.marginPct}%`
            ])
          }
        : null,
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.netSale),
              fmt(c.cogs),
              fmt(c.grossProfit),
              `${c.marginPct}%`
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Summary*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Sales Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.grandTotal),
              fmt(c.amountPaid),
              fmt(c.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Price', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgPrice),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportPurchaseSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computePurchaseSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Purchase Summary*\n${range}\n\n` +
    `Bills: ${s.billCount || 0}\n` +
    `Net Purchases: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Purchase Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Bills: ${s.billCount || 0}`,
          `Net Purchases: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.supplierRows?.length
        ? {
            heading: 'By Supplier',
            columns: ['Supplier', 'Bills', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.supplierRows.map((sup) => [
              sup.supplierName || '',
              sup.billCount,
              fmt(sup.grandTotal),
              fmt(sup.amountPaid),
              fmt(sup.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Cost', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgCost),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

function buildScreenshotNarration(extracted, partyLabel, caption) {
  const parts = [];
  if (caption) parts.push(caption.trim());
  else if (extracted.purpose) parts.push(extracted.purpose);

  if (partyLabel) parts.push(partyLabel);
  else if (extracted.direction === 'OUT' && extracted.receiverTitle) parts.push(`To: ${extracted.receiverTitle}`);
  else if (extracted.direction === 'IN' && extracted.senderTitle) parts.push(`From: ${extracted.senderTitle}`);

  if (extracted.reference) parts.push(`Ref: ${extracted.reference}`);
  return parts.join(' | ') || 'WhatsApp bank payment screenshot';
}

async function handlePaymentScreenshot(waUser, mediaId, caption) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  const media = await downloadWhatsAppMedia(mediaId);
  if (!media.ok) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ Could not download screenshot: ${media.error}`);
    return;
  }

  let extracted;
  try {
    extracted = await extractPaymentFromScreenshot(media.buffer, media.mimeType, caption);
  } catch (err) {
    console.error('[whatsapp] screenshot parse failed:', err);
    if (err.code === 'MISSING_API_KEY') {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '⚠️ Gemini API key is not set yet. Please add GEMINI_API_KEY in backend/.env to read screenshots.'
      );
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not read payment details from this screenshot. Please try a clearer image.');
    return;
  }

  if (!extracted.isPaymentScreenshot || !(extracted.amount > 0)) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      '❌ No valid bank payment amount was found in this image. Please send a clear bank transfer screenshot.'
    );
    return;
  }

  const matched = await matchAccountsForScreenshot(extracted, caption);

  if (matched.allBankAccounts.length === 0) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ No active Bank/Cash accounts exist in the ERP yet. Please create one first.');
    return;
  }

  const pending = {
    step: null,
    amount: extracted.amount,
    date: extracted.date || new Date().toISOString().slice(0, 10),
    direction: matched.direction,
    reference: extracted.reference || '',
    narration: buildScreenshotNarration(
      { ...extracted, direction: matched.direction },
      matched.matchedPartyLabel,
      caption
    ),
    bankAccountId: matched.bankAccount ? String(matched.bankAccount._id) : null,
    bankGlAccountId: matched.bankAccount?.account ? String(matched.bankAccount.account._id) : null,
    bankLabel: matched.bankAccount
      ? `${matched.bankAccount.name}${matched.bankAccount.account?.code ? ` (${matched.bankAccount.account.code})` : ''}`
      : '',
    contraAccountId: matched.contraAccount ? String(matched.contraAccount._id) : null,
    contraLabel: matched.contraAccount ? `${matched.contraAccount.name} (${matched.contraAccount.code})` : '',
    partyLabel: matched.matchedPartyLabel || ''
  };

  await advanceScreenshotFlow(waUser, pending);
}

async function advanceScreenshotFlow(waUser, pending) {
  if (pending.direction !== 'IN' && pending.direction !== 'OUT') {
    pending.step = 'NEED_DIRECTION';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read*\nAmount: ${fmt(pending.amount)}\nDate: ${pending.date}${pending.reference ? `\nRef: ${pending.reference}` : ''}\n\n` +
        'Is this money *IN* (received) or *OUT* (paid)?\nReply *IN*, *OUT*, or *CANCEL*.'
    );
    return;
  }

  if (!pending.bankGlAccountId) {
    const bankAccounts = await BankAccount.find({ isActive: true }).populate('account').sort({ name: 1 });
    pending.step = 'NEED_BANK';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    const listText = bankAccounts
      .map((b, idx) => `${idx + 1}. ${b.name}${b.bankName ? ` (${b.bankName})` : ''}`)
      .join('\n');

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        `Bank account auto-detect nahi ho saka. Yeh kis bank account se hai?\n${listText}\n\n` +
        'Reply with the number or bank name (or *CANCEL*).'
    );
    return;
  }

  if (!pending.contraAccountId) {
    pending.step = 'NEED_CONTRA';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Bank: ${pending.bankLabel}\n` +
        `Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        'Yeh kis account se hogi? (Account name, code, customer, ya supplier ka naam likhein — ya *LIST* likhein accounts dekhne ke liye, ya *CANCEL*)'
    );
    return;
  }

  pending.step = 'CONFIRM';
  waUser.pendingScreenshot = pending;
  waUser.markModified('pendingScreenshot');
  await waUser.save();

  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `📝 *Confirm Journal Entry*\n\n` +
      `Debit: ${debitLabel} — ${fmt(pending.amount)}\n` +
      `Credit: ${creditLabel} — ${fmt(pending.amount)}\n` +
      `Date: ${pending.date}\n` +
      `${pending.reference ? `Ref: ${pending.reference}\n` : ''}` +
      `Narration: ${pending.narration}\n\n` +
      'Reply *YES* to post or *NO* to cancel.'
  );
}

async function handlePendingScreenshotReply(waUser, text) {
  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();
  const pending = { ...waUser.pendingScreenshot };

  if (lower === 'cancel' || (pending.step !== 'CONFIRM' && lower === 'no')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
    return;
  }

  if (pending.step === 'NEED_DIRECTION') {
    if (lower === 'in' || lower === 'received' || lower === 'deposit') {
      pending.direction = 'IN';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    if (lower === 'out' || lower === 'paid' || lower === 'sent' || lower === 'payment') {
      pending.direction = 'OUT';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *IN*, *OUT*, or *CANCEL*.');
    return;
  }

  if (pending.step === 'NEED_BANK') {
    const bankAcc = await resolveBankAccountReply(trimmed);
    if (!bankAcc || !bankAcc.account) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Bank account not matched. Please reply with the number or exact name (or *CANCEL*).');
      return;
    }
    pending.bankAccountId = String(bankAcc._id);
    pending.bankGlAccountId = String(bankAcc.account._id);
    pending.bankLabel = `${bankAcc.name}${bankAcc.account.code ? ` (${bankAcc.account.code})` : ''}`;
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'NEED_CONTRA') {
    if (lower === 'list') {
      const accounts = await Account.find({ isActive: true }).sort({ code: 1 }).limit(30).lean();
      const lines = accounts.map((a) => `• ${a.code} — ${a.name}`).join('\n');
      await sendWhatsAppMessage(waUser.phoneNumber, `📋 *Accounts:*\n${lines}\n\nReply with account code or name (or *CANCEL*).`);
      return;
    }

    const resolved = await resolveContraAccountReply(trimmed, pending.direction);
    if (!resolved) {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '❌ Account not found or ambiguous. Reply with exact account code/name, *LIST*, or *CANCEL*.'
      );
      return;
    }

    if (String(resolved.account._id) === String(pending.bankGlAccountId)) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Contra account cannot be the same as the bank account.');
      return;
    }

    pending.contraAccountId = String(resolved.account._id);
    pending.contraLabel = `${resolved.account.name} (${resolved.account.code})`;
    if (resolved.partyLabel) {
      pending.narration = `${resolved.partyLabel} | ${pending.narration}`;
    }
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'CONFIRM') {
    if (lower === 'yes' || lower === 'y') {
      await postScreenshotJournal(waUser, pending);
      return;
    }
    if (lower === 'no' || lower === 'n') {
      waUser.pendingScreenshot = null;
      await waUser.save();
      await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to post the journal entry, or *NO* to cancel.');
  }
}

async function postScreenshotJournal(waUser, pending) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  // Atomically claim & clear pendingScreenshot so a rapid double "YES" cannot post twice.
  const claimed = await WhatsAppUser.findOneAndUpdate(
    { _id: waUser._id, 'pendingScreenshot.step': 'CONFIRM' },
    { $set: { pendingScreenshot: null } },
    { new: false }
  );
  if (!claimed) {
    return;
  }
  waUser.pendingScreenshot = null;

  const debitAccountId = pending.direction === 'IN' ? pending.bankGlAccountId : pending.contraAccountId;
  const creditAccountId = pending.direction === 'IN' ? pending.contraAccountId : pending.bankGlAccountId;
  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  try {
    const entry = await withTransaction(async () => {
      return postJournal({
        date: pending.date ? new Date(pending.date) : new Date(),
        sourceType: 'MANUAL',
        reference: pending.reference || '',
        narration: pending.narration || 'WhatsApp bank payment screenshot',
        lines: [
          { account: debitAccountId, debit: pending.amount, credit: 0, memo: pending.narration || '' },
          { account: creditAccountId, debit: 0, credit: pending.amount, memo: pending.narration || '' }
        ],
        createdBy: waUser.erpUserId
      });
    });

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Journal entry posted.\n\nEntry #: ${entry.entryNumber}\nDebit: ${debitLabel} — ${fmt(pending.amount)}\nCredit: ${creditLabel} — ${fmt(pending.amount)}`
    );
  } catch (err) {
    console.error('[whatsapp] screenshot journal post failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Journal entry could not be posted. Please try again.');
  }
}

async function handleAiCommandFallback(waUser, rawText) {
  let aiResult = null;
  try {
    aiResult = await interpretNaturalLanguageCommand(rawText);
  } catch (err) {
    console.error('[whatsapp] AI fallback parse failed:', err);
    return false;
  }

  if (!aiResult?.commandText) return false;

  const parsedCommand = parseCommand(aiResult.commandText);
  if (!parsedCommand || parsedCommand.action === 'LOGOUT') return false;

  if (isReadOnlyAction(parsedCommand.action)) {
    await dispatchLine(waUser, parsedCommand, aiResult.commandText, { skipAiFallback: true });
    return true;
  }

  waUser.pendingAiCommand = {
    commandText: aiResult.commandText,
    summary: aiResult.summary || aiResult.commandText
  };
  waUser.markModified('pendingAiCommand');
  await waUser.save();

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `🤖 *Samjha gaya command:*\n${aiResult.summary}\n\n` +
      `Command: \`${aiResult.commandText}\`\n\n` +
      'Kya main yeh execute kar doon? Reply *YES* ya *NO*.'
  );
  return true;
}

async function handlePendingAiCommandConfirmation(waUser, text) {
  const answer = String(text || '').trim().toLowerCase();

  if (answer === 'yes' || answer === 'y') {
    const claimed = await WhatsAppUser.findOneAndUpdate(
      { _id: waUser._id, pendingAiCommand: { $ne: null } },
      { $set: { pendingAiCommand: null } },
      { new: false }
    );
    const pending = claimed?.pendingAiCommand;
    waUser.pendingAiCommand = null;

    if (!pending?.commandText) return;

    const parsedCommand = parseCommand(pending.commandText);
    if (!parsedCommand) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not execute interpreted command. Please try rephrasing.');
      return;
    }

    await dispatchLine(waUser, parsedCommand, pending.commandText, { skipAiFallback: true });
    return;
  }

  if (answer === 'no' || answer === 'n' || answer === 'cancel') {
    waUser.pendingAiCommand = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. Nothing was changed.');
    return;
  }

  await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to execute, or *NO* to cancel.');
}

async function handleReportBalanceSheet(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeBalanceSheet({});
  const asOf = `As of ${humanDate(new Date())}`;
  const balancedLine = result.balanced ? '✅ Balanced' : '⚠️ Out of balance — check postings in the ERP';

  const textBody =
    `📊 *Balance Sheet*\n${asOf}\n\n` +
    `Total Assets: ${fmt(result.totalAssets)}\n` +
    `Total Liabilities: ${fmt(result.totalLiabilities)}\n` +
    `Total Equity: ${fmt(result.totalEquity)}\n\n${balancedLine}`;

  const spec = {
    title: 'Balance Sheet',
    subtitle: asOf,
    sections: [
      { lines: [`Total Assets: ${fmt(result.totalAssets)}`, `Total Liabilities: ${fmt(result.totalLiabilities)}`, `Total Equity: ${fmt(result.totalEquity)}`, result.balanced ? 'Balanced' : 'Out of balance — check postings in the ERP'] },
      result.assets.length ? { heading: 'Assets', columns: ['Code', 'Account', 'Amount'], rows: result.assets.map((a) => [a.code, a.name, fmt(a.amount)]) } : null,
      result.liabilities.length ? { heading: 'Liabilities', columns: ['Code', 'Account', 'Amount'], rows: result.liabilities.map((a) => [a.code, a.name, fmt(a.amount)]) } : null,
      result.equity.length ? { heading: 'Equity', columns: ['Code', 'Account', 'Amount'], rows: result.equity.map((a) => [a.code, a.name, fmt(a.amount)]) } : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesPL(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesProfitLoss({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Profit & Loss*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netSale || 0)}\n` +
    `COGS: ${fmt(s.cogs || 0)}\n` +
    `Gross Profit: *${fmt(s.grossProfit || 0)}* (${s.marginPct || 0}%)`;

  const spec = {
    title: 'Sales Profit & Loss',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netSale || 0)}`,
          `COGS: ${fmt(s.cogs || 0)}`,
          `Gross Profit: ${fmt(s.grossProfit || 0)} (${s.marginPct || 0}%)`
        ]
      },
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.netSale),
              fmt(p.cogs),
              fmt(p.grossProfit),
              `${p.marginPct}%`
            ])
          }
        : null,
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.netSale),
              fmt(c.cogs),
              fmt(c.grossProfit),
              `${c.marginPct}%`
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Summary*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Sales Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.grandTotal),
              fmt(c.amountPaid),
              fmt(c.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Price', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgPrice),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportPurchaseSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computePurchaseSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Purchase Summary*\n${range}\n\n` +
    `Bills: ${s.billCount || 0}\n` +
    `Net Purchases: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Purchase Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Bills: ${s.billCount || 0}`,
          `Net Purchases: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.supplierRows?.length
        ? {
            heading: 'By Supplier',
            columns: ['Supplier', 'Bills', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.supplierRows.map((sup) => [
              sup.supplierName || '',
              sup.billCount,
              fmt(sup.grandTotal),
              fmt(sup.amountPaid),
              fmt(sup.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Cost', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgCost),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

function buildScreenshotNarration(extracted, partyLabel, caption) {
  const parts = [];
  if (caption) parts.push(caption.trim());
  else if (extracted.purpose) parts.push(extracted.purpose);

  if (partyLabel) parts.push(partyLabel);
  else if (extracted.direction === 'OUT' && extracted.receiverTitle) parts.push(`To: ${extracted.receiverTitle}`);
  else if (extracted.direction === 'IN' && extracted.senderTitle) parts.push(`From: ${extracted.senderTitle}`);

  if (extracted.reference) parts.push(`Ref: ${extracted.reference}`);
  return parts.join(' | ') || 'WhatsApp bank payment screenshot';
}

async function handlePaymentScreenshot(waUser, mediaId, caption) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  const media = await downloadWhatsAppMedia(mediaId);
  if (!media.ok) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ Could not download screenshot: ${media.error}`);
    return;
  }

  let extracted;
  try {
    extracted = await extractPaymentFromScreenshot(media.buffer, media.mimeType, caption);
  } catch (err) {
    console.error('[whatsapp] screenshot parse failed:', err);
    if (err.code === 'MISSING_API_KEY') {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '⚠️ Gemini API key is not set yet. Please add GEMINI_API_KEY in backend/.env to read screenshots.'
      );
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not read payment details from this screenshot. Please try a clearer image.');
    return;
  }

  if (!extracted.isPaymentScreenshot || !(extracted.amount > 0)) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      '❌ No valid bank payment amount was found in this image. Please send a clear bank transfer screenshot.'
    );
    return;
  }

  const matched = await matchAccountsForScreenshot(extracted, caption);

  if (matched.allBankAccounts.length === 0) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ No active Bank/Cash accounts exist in the ERP yet. Please create one first.');
    return;
  }

  const pending = {
    step: null,
    amount: extracted.amount,
    date: extracted.date || new Date().toISOString().slice(0, 10),
    direction: matched.direction,
    reference: extracted.reference || '',
    narration: buildScreenshotNarration(
      { ...extracted, direction: matched.direction },
      matched.matchedPartyLabel,
      caption
    ),
    bankAccountId: matched.bankAccount ? String(matched.bankAccount._id) : null,
    bankGlAccountId: matched.bankAccount?.account ? String(matched.bankAccount.account._id) : null,
    bankLabel: matched.bankAccount
      ? `${matched.bankAccount.name}${matched.bankAccount.account?.code ? ` (${matched.bankAccount.account.code})` : ''}`
      : '',
    contraAccountId: matched.contraAccount ? String(matched.contraAccount._id) : null,
    contraLabel: matched.contraAccount ? `${matched.contraAccount.name} (${matched.contraAccount.code})` : '',
    partyLabel: matched.matchedPartyLabel || ''
  };

  await advanceScreenshotFlow(waUser, pending);
}

async function advanceScreenshotFlow(waUser, pending) {
  if (pending.direction !== 'IN' && pending.direction !== 'OUT') {
    pending.step = 'NEED_DIRECTION';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read*\nAmount: ${fmt(pending.amount)}\nDate: ${pending.date}${pending.reference ? `\nRef: ${pending.reference}` : ''}\n\n` +
        'Is this money *IN* (received) or *OUT* (paid)?\nReply *IN*, *OUT*, or *CANCEL*.'
    );
    return;
  }

  if (!pending.bankGlAccountId) {
    const bankAccounts = await BankAccount.find({ isActive: true }).populate('account').sort({ name: 1 });
    pending.step = 'NEED_BANK';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    const listText = bankAccounts
      .map((b, idx) => `${idx + 1}. ${b.name}${b.bankName ? ` (${b.bankName})` : ''}`)
      .join('\n');

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        `Bank account auto-detect nahi ho saka. Yeh kis bank account se hai?\n${listText}\n\n` +
        'Reply with the number or bank name (or *CANCEL*).'
    );
    return;
  }

  if (!pending.contraAccountId) {
    pending.step = 'NEED_CONTRA';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Bank: ${pending.bankLabel}\n` +
        `Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        'Yeh kis account se hogi? (Account name, code, customer, ya supplier ka naam likhein — ya *LIST* likhein accounts dekhne ke liye, ya *CANCEL*)'
    );
    return;
  }

  pending.step = 'CONFIRM';
  waUser.pendingScreenshot = pending;
  waUser.markModified('pendingScreenshot');
  await waUser.save();

  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `📝 *Confirm Journal Entry*\n\n` +
      `Debit: ${debitLabel} — ${fmt(pending.amount)}\n` +
      `Credit: ${creditLabel} — ${fmt(pending.amount)}\n` +
      `Date: ${pending.date}\n` +
      `${pending.reference ? `Ref: ${pending.reference}\n` : ''}` +
      `Narration: ${pending.narration}\n\n` +
      'Reply *YES* to post or *NO* to cancel.'
  );
}

async function handlePendingScreenshotReply(waUser, text) {
  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();
  const pending = { ...waUser.pendingScreenshot };

  if (lower === 'cancel' || (pending.step !== 'CONFIRM' && lower === 'no')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
    return;
  }

  if (pending.step === 'NEED_DIRECTION') {
    if (lower === 'in' || lower === 'received' || lower === 'deposit') {
      pending.direction = 'IN';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    if (lower === 'out' || lower === 'paid' || lower === 'sent' || lower === 'payment') {
      pending.direction = 'OUT';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *IN*, *OUT*, or *CANCEL*.');
    return;
  }

  if (pending.step === 'NEED_BANK') {
    const bankAcc = await resolveBankAccountReply(trimmed);
    if (!bankAcc || !bankAcc.account) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Bank account not matched. Please reply with the number or exact name (or *CANCEL*).');
      return;
    }
    pending.bankAccountId = String(bankAcc._id);
    pending.bankGlAccountId = String(bankAcc.account._id);
    pending.bankLabel = `${bankAcc.name}${bankAcc.account.code ? ` (${bankAcc.account.code})` : ''}`;
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'NEED_CONTRA') {
    if (lower === 'list') {
      const accounts = await Account.find({ isActive: true }).sort({ code: 1 }).limit(30).lean();
      const lines = accounts.map((a) => `• ${a.code} — ${a.name}`).join('\n');
      await sendWhatsAppMessage(waUser.phoneNumber, `📋 *Accounts:*\n${lines}\n\nReply with account code or name (or *CANCEL*).`);
      return;
    }

    const resolved = await resolveContraAccountReply(trimmed, pending.direction);
    if (!resolved) {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '❌ Account not found or ambiguous. Reply with exact account code/name, *LIST*, or *CANCEL*.'
      );
      return;
    }

    if (String(resolved.account._id) === String(pending.bankGlAccountId)) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Contra account cannot be the same as the bank account.');
      return;
    }

    pending.contraAccountId = String(resolved.account._id);
    pending.contraLabel = `${resolved.account.name} (${resolved.account.code})`;
    if (resolved.partyLabel) {
      pending.narration = `${resolved.partyLabel} | ${pending.narration}`;
    }
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'CONFIRM') {
    if (lower === 'yes' || lower === 'y') {
      await postScreenshotJournal(waUser, pending);
      return;
    }
    if (lower === 'no' || lower === 'n') {
      waUser.pendingScreenshot = null;
      await waUser.save();
      await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to post the journal entry, or *NO* to cancel.');
  }
}

async function postScreenshotJournal(waUser, pending) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  // Atomically claim & clear pendingScreenshot so a rapid double "YES" cannot post twice.
  const claimed = await WhatsAppUser.findOneAndUpdate(
    { _id: waUser._id, 'pendingScreenshot.step': 'CONFIRM' },
    { $set: { pendingScreenshot: null } },
    { new: false }
  );
  if (!claimed) {
    return;
  }
  waUser.pendingScreenshot = null;

  const debitAccountId = pending.direction === 'IN' ? pending.bankGlAccountId : pending.contraAccountId;
  const creditAccountId = pending.direction === 'IN' ? pending.contraAccountId : pending.bankGlAccountId;
  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  try {
    const entry = await withTransaction(async () => {
      return postJournal({
        date: pending.date ? new Date(pending.date) : new Date(),
        sourceType: 'MANUAL',
        reference: pending.reference || '',
        narration: pending.narration || 'WhatsApp bank payment screenshot',
        lines: [
          { account: debitAccountId, debit: pending.amount, credit: 0, memo: pending.narration || '' },
          { account: creditAccountId, debit: 0, credit: pending.amount, memo: pending.narration || '' }
        ],
        createdBy: waUser.erpUserId
      });
    });

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Journal entry posted.\n\nEntry #: ${entry.entryNumber}\nDebit: ${debitLabel} — ${fmt(pending.amount)}\nCredit: ${creditLabel} — ${fmt(pending.amount)}`
    );
  } catch (err) {
    console.error('[whatsapp] screenshot journal post failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Journal entry could not be posted. Please try again.');
  }
}

async function handleAiCommandFallback(waUser, rawText) {
  let aiResult = null;
  try {
    aiResult = await interpretNaturalLanguageCommand(rawText);
  } catch (err) {
    console.error('[whatsapp] AI fallback parse failed:', err);
    return false;
  }

  if (!aiResult?.commandText) return false;

  const parsedCommand = parseCommand(aiResult.commandText);
  if (!parsedCommand || parsedCommand.action === 'LOGOUT') return false;

  if (isReadOnlyAction(parsedCommand.action)) {
    await dispatchLine(waUser, parsedCommand, aiResult.commandText, { skipAiFallback: true });
    return true;
  }

  waUser.pendingAiCommand = {
    commandText: aiResult.commandText,
    summary: aiResult.summary || aiResult.commandText
  };
  waUser.markModified('pendingAiCommand');
  await waUser.save();

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `🤖 *Samjha gaya command:*\n${aiResult.summary}\n\n` +
      `Command: \`${aiResult.commandText}\`\n\n` +
      'Kya main yeh execute kar doon? Reply *YES* ya *NO*.'
  );
  return true;
}

async function handlePendingAiCommandConfirmation(waUser, text) {
  const answer = String(text || '').trim().toLowerCase();

  if (answer === 'yes' || answer === 'y') {
    const claimed = await WhatsAppUser.findOneAndUpdate(
      { _id: waUser._id, pendingAiCommand: { $ne: null } },
      { $set: { pendingAiCommand: null } },
      { new: false }
    );
    const pending = claimed?.pendingAiCommand;
    waUser.pendingAiCommand = null;

    if (!pending?.commandText) return;

    const parsedCommand = parseCommand(pending.commandText);
    if (!parsedCommand) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not execute interpreted command. Please try rephrasing.');
      return;
    }

    await dispatchLine(waUser, parsedCommand, pending.commandText, { skipAiFallback: true });
    return;
  }

  if (answer === 'no' || answer === 'n' || answer === 'cancel') {
    waUser.pendingAiCommand = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. Nothing was changed.');
    return;
  }

  await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to execute, or *NO* to cancel.');
}

async function handleReportTrialBalance(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeTrialBalance({ from: data.from, to: data.to });
  const range = periodLabel(data);
  const balancedLine = result.totalDebit === result.totalCredit ? '✅ Balanced' : '⚠️ Out of balance';

  const textBody =
    `📊 *Trial Balance*\n${range}\n\n` +
    `Total Debit: ${fmt(result.totalDebit)}\n` +
    `Total Credit: ${fmt(result.totalCredit)}\n\n${balancedLine}`;

  const spec = {
    title: 'Trial Balance',
    subtitle: range,
    sections: [
      { lines: [`Total Debit: ${fmt(result.totalDebit)}`, `Total Credit: ${fmt(result.totalCredit)}`, result.totalDebit === result.totalCredit ? 'Balanced' : 'Out of balance'] },
      { columns: ['Code', 'Account', 'Type', 'Debit', 'Credit'], rows: result.rows.map((r) => [r.code, r.name, r.type, r.debit ? fmt(r.debit) : '', r.credit ? fmt(r.credit) : '']) }
    ]
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesPL(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesProfitLoss({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Profit & Loss*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netSale || 0)}\n` +
    `COGS: ${fmt(s.cogs || 0)}\n` +
    `Gross Profit: *${fmt(s.grossProfit || 0)}* (${s.marginPct || 0}%)`;

  const spec = {
    title: 'Sales Profit & Loss',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netSale || 0)}`,
          `COGS: ${fmt(s.cogs || 0)}`,
          `Gross Profit: ${fmt(s.grossProfit || 0)} (${s.marginPct || 0}%)`
        ]
      },
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.netSale),
              fmt(p.cogs),
              fmt(p.grossProfit),
              `${p.marginPct}%`
            ])
          }
        : null,
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.netSale),
              fmt(c.cogs),
              fmt(c.grossProfit),
              `${c.marginPct}%`
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Summary*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Sales Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.grandTotal),
              fmt(c.amountPaid),
              fmt(c.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Price', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgPrice),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportPurchaseSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computePurchaseSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Purchase Summary*\n${range}\n\n` +
    `Bills: ${s.billCount || 0}\n` +
    `Net Purchases: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Purchase Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Bills: ${s.billCount || 0}`,
          `Net Purchases: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.supplierRows?.length
        ? {
            heading: 'By Supplier',
            columns: ['Supplier', 'Bills', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.supplierRows.map((sup) => [
              sup.supplierName || '',
              sup.billCount,
              fmt(sup.grandTotal),
              fmt(sup.amountPaid),
              fmt(sup.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Cost', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgCost),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

function buildScreenshotNarration(extracted, partyLabel, caption) {
  const parts = [];
  if (caption) parts.push(caption.trim());
  else if (extracted.purpose) parts.push(extracted.purpose);

  if (partyLabel) parts.push(partyLabel);
  else if (extracted.direction === 'OUT' && extracted.receiverTitle) parts.push(`To: ${extracted.receiverTitle}`);
  else if (extracted.direction === 'IN' && extracted.senderTitle) parts.push(`From: ${extracted.senderTitle}`);

  if (extracted.reference) parts.push(`Ref: ${extracted.reference}`);
  return parts.join(' | ') || 'WhatsApp bank payment screenshot';
}

async function handlePaymentScreenshot(waUser, mediaId, caption) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  const media = await downloadWhatsAppMedia(mediaId);
  if (!media.ok) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ Could not download screenshot: ${media.error}`);
    return;
  }

  let extracted;
  try {
    extracted = await extractPaymentFromScreenshot(media.buffer, media.mimeType, caption);
  } catch (err) {
    console.error('[whatsapp] screenshot parse failed:', err);
    if (err.code === 'MISSING_API_KEY') {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '⚠️ Gemini API key is not set yet. Please add GEMINI_API_KEY in backend/.env to read screenshots.'
      );
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not read payment details from this screenshot. Please try a clearer image.');
    return;
  }

  if (!extracted.isPaymentScreenshot || !(extracted.amount > 0)) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      '❌ No valid bank payment amount was found in this image. Please send a clear bank transfer screenshot.'
    );
    return;
  }

  const matched = await matchAccountsForScreenshot(extracted, caption);

  if (matched.allBankAccounts.length === 0) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ No active Bank/Cash accounts exist in the ERP yet. Please create one first.');
    return;
  }

  const pending = {
    step: null,
    amount: extracted.amount,
    date: extracted.date || new Date().toISOString().slice(0, 10),
    direction: matched.direction,
    reference: extracted.reference || '',
    narration: buildScreenshotNarration(
      { ...extracted, direction: matched.direction },
      matched.matchedPartyLabel,
      caption
    ),
    bankAccountId: matched.bankAccount ? String(matched.bankAccount._id) : null,
    bankGlAccountId: matched.bankAccount?.account ? String(matched.bankAccount.account._id) : null,
    bankLabel: matched.bankAccount
      ? `${matched.bankAccount.name}${matched.bankAccount.account?.code ? ` (${matched.bankAccount.account.code})` : ''}`
      : '',
    contraAccountId: matched.contraAccount ? String(matched.contraAccount._id) : null,
    contraLabel: matched.contraAccount ? `${matched.contraAccount.name} (${matched.contraAccount.code})` : '',
    partyLabel: matched.matchedPartyLabel || ''
  };

  await advanceScreenshotFlow(waUser, pending);
}

async function advanceScreenshotFlow(waUser, pending) {
  if (pending.direction !== 'IN' && pending.direction !== 'OUT') {
    pending.step = 'NEED_DIRECTION';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read*\nAmount: ${fmt(pending.amount)}\nDate: ${pending.date}${pending.reference ? `\nRef: ${pending.reference}` : ''}\n\n` +
        'Is this money *IN* (received) or *OUT* (paid)?\nReply *IN*, *OUT*, or *CANCEL*.'
    );
    return;
  }

  if (!pending.bankGlAccountId) {
    const bankAccounts = await BankAccount.find({ isActive: true }).populate('account').sort({ name: 1 });
    pending.step = 'NEED_BANK';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    const listText = bankAccounts
      .map((b, idx) => `${idx + 1}. ${b.name}${b.bankName ? ` (${b.bankName})` : ''}`)
      .join('\n');

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        `Bank account auto-detect nahi ho saka. Yeh kis bank account se hai?\n${listText}\n\n` +
        'Reply with the number or bank name (or *CANCEL*).'
    );
    return;
  }

  if (!pending.contraAccountId) {
    pending.step = 'NEED_CONTRA';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Bank: ${pending.bankLabel}\n` +
        `Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        'Yeh kis account se hogi? (Account name, code, customer, ya supplier ka naam likhein — ya *LIST* likhein accounts dekhne ke liye, ya *CANCEL*)'
    );
    return;
  }

  pending.step = 'CONFIRM';
  waUser.pendingScreenshot = pending;
  waUser.markModified('pendingScreenshot');
  await waUser.save();

  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `📝 *Confirm Journal Entry*\n\n` +
      `Debit: ${debitLabel} — ${fmt(pending.amount)}\n` +
      `Credit: ${creditLabel} — ${fmt(pending.amount)}\n` +
      `Date: ${pending.date}\n` +
      `${pending.reference ? `Ref: ${pending.reference}\n` : ''}` +
      `Narration: ${pending.narration}\n\n` +
      'Reply *YES* to post or *NO* to cancel.'
  );
}

async function handlePendingScreenshotReply(waUser, text) {
  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();
  const pending = { ...waUser.pendingScreenshot };

  if (lower === 'cancel' || (pending.step !== 'CONFIRM' && lower === 'no')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
    return;
  }

  if (pending.step === 'NEED_DIRECTION') {
    if (lower === 'in' || lower === 'received' || lower === 'deposit') {
      pending.direction = 'IN';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    if (lower === 'out' || lower === 'paid' || lower === 'sent' || lower === 'payment') {
      pending.direction = 'OUT';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *IN*, *OUT*, or *CANCEL*.');
    return;
  }

  if (pending.step === 'NEED_BANK') {
    const bankAcc = await resolveBankAccountReply(trimmed);
    if (!bankAcc || !bankAcc.account) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Bank account not matched. Please reply with the number or exact name (or *CANCEL*).');
      return;
    }
    pending.bankAccountId = String(bankAcc._id);
    pending.bankGlAccountId = String(bankAcc.account._id);
    pending.bankLabel = `${bankAcc.name}${bankAcc.account.code ? ` (${bankAcc.account.code})` : ''}`;
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'NEED_CONTRA') {
    if (lower === 'list') {
      const accounts = await Account.find({ isActive: true }).sort({ code: 1 }).limit(30).lean();
      const lines = accounts.map((a) => `• ${a.code} — ${a.name}`).join('\n');
      await sendWhatsAppMessage(waUser.phoneNumber, `📋 *Accounts:*\n${lines}\n\nReply with account code or name (or *CANCEL*).`);
      return;
    }

    const resolved = await resolveContraAccountReply(trimmed, pending.direction);
    if (!resolved) {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '❌ Account not found or ambiguous. Reply with exact account code/name, *LIST*, or *CANCEL*.'
      );
      return;
    }

    if (String(resolved.account._id) === String(pending.bankGlAccountId)) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Contra account cannot be the same as the bank account.');
      return;
    }

    pending.contraAccountId = String(resolved.account._id);
    pending.contraLabel = `${resolved.account.name} (${resolved.account.code})`;
    if (resolved.partyLabel) {
      pending.narration = `${resolved.partyLabel} | ${pending.narration}`;
    }
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'CONFIRM') {
    if (lower === 'yes' || lower === 'y') {
      await postScreenshotJournal(waUser, pending);
      return;
    }
    if (lower === 'no' || lower === 'n') {
      waUser.pendingScreenshot = null;
      await waUser.save();
      await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to post the journal entry, or *NO* to cancel.');
  }
}

async function postScreenshotJournal(waUser, pending) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  // Atomically claim & clear pendingScreenshot so a rapid double "YES" cannot post twice.
  const claimed = await WhatsAppUser.findOneAndUpdate(
    { _id: waUser._id, 'pendingScreenshot.step': 'CONFIRM' },
    { $set: { pendingScreenshot: null } },
    { new: false }
  );
  if (!claimed) {
    return;
  }
  waUser.pendingScreenshot = null;

  const debitAccountId = pending.direction === 'IN' ? pending.bankGlAccountId : pending.contraAccountId;
  const creditAccountId = pending.direction === 'IN' ? pending.contraAccountId : pending.bankGlAccountId;
  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  try {
    const entry = await withTransaction(async () => {
      return postJournal({
        date: pending.date ? new Date(pending.date) : new Date(),
        sourceType: 'MANUAL',
        reference: pending.reference || '',
        narration: pending.narration || 'WhatsApp bank payment screenshot',
        lines: [
          { account: debitAccountId, debit: pending.amount, credit: 0, memo: pending.narration || '' },
          { account: creditAccountId, debit: 0, credit: pending.amount, memo: pending.narration || '' }
        ],
        createdBy: waUser.erpUserId
      });
    });

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Journal entry posted.\n\nEntry #: ${entry.entryNumber}\nDebit: ${debitLabel} — ${fmt(pending.amount)}\nCredit: ${creditLabel} — ${fmt(pending.amount)}`
    );
  } catch (err) {
    console.error('[whatsapp] screenshot journal post failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Journal entry could not be posted. Please try again.');
  }
}

async function handleAiCommandFallback(waUser, rawText) {
  let aiResult = null;
  try {
    aiResult = await interpretNaturalLanguageCommand(rawText);
  } catch (err) {
    console.error('[whatsapp] AI fallback parse failed:', err);
    return false;
  }

  if (!aiResult?.commandText) return false;

  const parsedCommand = parseCommand(aiResult.commandText);
  if (!parsedCommand || parsedCommand.action === 'LOGOUT') return false;

  if (isReadOnlyAction(parsedCommand.action)) {
    await dispatchLine(waUser, parsedCommand, aiResult.commandText, { skipAiFallback: true });
    return true;
  }

  waUser.pendingAiCommand = {
    commandText: aiResult.commandText,
    summary: aiResult.summary || aiResult.commandText
  };
  waUser.markModified('pendingAiCommand');
  await waUser.save();

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `🤖 *Samjha gaya command:*\n${aiResult.summary}\n\n` +
      `Command: \`${aiResult.commandText}\`\n\n` +
      'Kya main yeh execute kar doon? Reply *YES* ya *NO*.'
  );
  return true;
}

async function handlePendingAiCommandConfirmation(waUser, text) {
  const answer = String(text || '').trim().toLowerCase();

  if (answer === 'yes' || answer === 'y') {
    const claimed = await WhatsAppUser.findOneAndUpdate(
      { _id: waUser._id, pendingAiCommand: { $ne: null } },
      { $set: { pendingAiCommand: null } },
      { new: false }
    );
    const pending = claimed?.pendingAiCommand;
    waUser.pendingAiCommand = null;

    if (!pending?.commandText) return;

    const parsedCommand = parseCommand(pending.commandText);
    if (!parsedCommand) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not execute interpreted command. Please try rephrasing.');
      return;
    }

    await dispatchLine(waUser, parsedCommand, pending.commandText, { skipAiFallback: true });
    return;
  }

  if (answer === 'no' || answer === 'n' || answer === 'cancel') {
    waUser.pendingAiCommand = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. Nothing was changed.');
    return;
  }

  await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to execute, or *NO* to cancel.');
}

async function handleReportStock(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeStockSummary({});
  const lowStockItems = result.rows.filter((r) => r.belowReorder);

  if (data.lowOnly) {
    if (!lowStockItems.length) {
      await sendWhatsAppMessage(waUser.phoneNumber, '✅ No products are below their reorder level.');
      return;
    }

    const list = lowStockItems
      .slice(0, 15)
      .map((r) => `• ${r.name} (${r.sku}): ${r.totalQuantity} ${r.unit} — reorder at ${r.reorderLevel}`)
      .join('\n');
    const more = lowStockItems.length > 15 ? `\n…and ${lowStockItems.length - 15} more` : '';
    const textBody = `⚠️ *Low Stock* (${lowStockItems.length})\n\n${list}${more}`;

    const spec = {
      title: 'Low Stock Report',
      subtitle: `As of ${humanDate(new Date())}`,
      sections: [{ columns: ['SKU', 'Name', 'Qty', 'Unit', 'Reorder Level'], rows: lowStockItems.map((r) => [r.sku, r.name, r.totalQuantity, r.unit, r.reorderLevel]) }]
    };

    await deliverReport(waUser, data.format, spec, textBody);
    return;
  }

  const textBody =
    `📦 *Stock Summary*\n\n` +
    `Total stock value: ${fmt(result.totalStockValue)}\n` +
    `Products tracked: ${result.rows.length}\n` +
    `Below reorder level: ${lowStockItems.length}\n\n` +
    'Send "report low stock" to list them.';

  const spec = {
    title: 'Stock Summary',
    subtitle: `As of ${humanDate(new Date())}`,
    sections: [
      { lines: [`Total stock value: ${fmt(result.totalStockValue)}`, `Products tracked: ${result.rows.length}`, `Below reorder level: ${lowStockItems.length}`] },
      { columns: ['SKU', 'Name', 'Qty', 'Unit', 'Stock Value', 'Reorder Level', 'Below Reorder'], rows: result.rows.map((r) => [r.sku, r.name, r.totalQuantity, r.unit, fmt(r.stockValue), r.reorderLevel, r.belowReorder ? 'Yes' : 'No']) }
    ]
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesPL(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesProfitLoss({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Profit & Loss*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netSale || 0)}\n` +
    `COGS: ${fmt(s.cogs || 0)}\n` +
    `Gross Profit: *${fmt(s.grossProfit || 0)}* (${s.marginPct || 0}%)`;

  const spec = {
    title: 'Sales Profit & Loss',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netSale || 0)}`,
          `COGS: ${fmt(s.cogs || 0)}`,
          `Gross Profit: ${fmt(s.grossProfit || 0)} (${s.marginPct || 0}%)`
        ]
      },
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.netSale),
              fmt(p.cogs),
              fmt(p.grossProfit),
              `${p.marginPct}%`
            ])
          }
        : null,
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.netSale),
              fmt(c.cogs),
              fmt(c.grossProfit),
              `${c.marginPct}%`
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Summary*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Sales Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.grandTotal),
              fmt(c.amountPaid),
              fmt(c.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Price', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgPrice),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportPurchaseSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computePurchaseSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Purchase Summary*\n${range}\n\n` +
    `Bills: ${s.billCount || 0}\n` +
    `Net Purchases: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Purchase Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Bills: ${s.billCount || 0}`,
          `Net Purchases: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.supplierRows?.length
        ? {
            heading: 'By Supplier',
            columns: ['Supplier', 'Bills', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.supplierRows.map((sup) => [
              sup.supplierName || '',
              sup.billCount,
              fmt(sup.grandTotal),
              fmt(sup.amountPaid),
              fmt(sup.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Cost', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgCost),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

function buildScreenshotNarration(extracted, partyLabel, caption) {
  const parts = [];
  if (caption) parts.push(caption.trim());
  else if (extracted.purpose) parts.push(extracted.purpose);

  if (partyLabel) parts.push(partyLabel);
  else if (extracted.direction === 'OUT' && extracted.receiverTitle) parts.push(`To: ${extracted.receiverTitle}`);
  else if (extracted.direction === 'IN' && extracted.senderTitle) parts.push(`From: ${extracted.senderTitle}`);

  if (extracted.reference) parts.push(`Ref: ${extracted.reference}`);
  return parts.join(' | ') || 'WhatsApp bank payment screenshot';
}

async function handlePaymentScreenshot(waUser, mediaId, caption) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  const media = await downloadWhatsAppMedia(mediaId);
  if (!media.ok) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ Could not download screenshot: ${media.error}`);
    return;
  }

  let extracted;
  try {
    extracted = await extractPaymentFromScreenshot(media.buffer, media.mimeType, caption);
  } catch (err) {
    console.error('[whatsapp] screenshot parse failed:', err);
    if (err.code === 'MISSING_API_KEY') {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '⚠️ Gemini API key is not set yet. Please add GEMINI_API_KEY in backend/.env to read screenshots.'
      );
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not read payment details from this screenshot. Please try a clearer image.');
    return;
  }

  if (!extracted.isPaymentScreenshot || !(extracted.amount > 0)) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      '❌ No valid bank payment amount was found in this image. Please send a clear bank transfer screenshot.'
    );
    return;
  }

  const matched = await matchAccountsForScreenshot(extracted, caption);

  if (matched.allBankAccounts.length === 0) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ No active Bank/Cash accounts exist in the ERP yet. Please create one first.');
    return;
  }

  const pending = {
    step: null,
    amount: extracted.amount,
    date: extracted.date || new Date().toISOString().slice(0, 10),
    direction: matched.direction,
    reference: extracted.reference || '',
    narration: buildScreenshotNarration(
      { ...extracted, direction: matched.direction },
      matched.matchedPartyLabel,
      caption
    ),
    bankAccountId: matched.bankAccount ? String(matched.bankAccount._id) : null,
    bankGlAccountId: matched.bankAccount?.account ? String(matched.bankAccount.account._id) : null,
    bankLabel: matched.bankAccount
      ? `${matched.bankAccount.name}${matched.bankAccount.account?.code ? ` (${matched.bankAccount.account.code})` : ''}`
      : '',
    contraAccountId: matched.contraAccount ? String(matched.contraAccount._id) : null,
    contraLabel: matched.contraAccount ? `${matched.contraAccount.name} (${matched.contraAccount.code})` : '',
    partyLabel: matched.matchedPartyLabel || ''
  };

  await advanceScreenshotFlow(waUser, pending);
}

async function advanceScreenshotFlow(waUser, pending) {
  if (pending.direction !== 'IN' && pending.direction !== 'OUT') {
    pending.step = 'NEED_DIRECTION';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read*\nAmount: ${fmt(pending.amount)}\nDate: ${pending.date}${pending.reference ? `\nRef: ${pending.reference}` : ''}\n\n` +
        'Is this money *IN* (received) or *OUT* (paid)?\nReply *IN*, *OUT*, or *CANCEL*.'
    );
    return;
  }

  if (!pending.bankGlAccountId) {
    const bankAccounts = await BankAccount.find({ isActive: true }).populate('account').sort({ name: 1 });
    pending.step = 'NEED_BANK';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    const listText = bankAccounts
      .map((b, idx) => `${idx + 1}. ${b.name}${b.bankName ? ` (${b.bankName})` : ''}`)
      .join('\n');

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        `Bank account auto-detect nahi ho saka. Yeh kis bank account se hai?\n${listText}\n\n` +
        'Reply with the number or bank name (or *CANCEL*).'
    );
    return;
  }

  if (!pending.contraAccountId) {
    pending.step = 'NEED_CONTRA';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Bank: ${pending.bankLabel}\n` +
        `Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        'Yeh kis account se hogi? (Account name, code, customer, ya supplier ka naam likhein — ya *LIST* likhein accounts dekhne ke liye, ya *CANCEL*)'
    );
    return;
  }

  pending.step = 'CONFIRM';
  waUser.pendingScreenshot = pending;
  waUser.markModified('pendingScreenshot');
  await waUser.save();

  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `📝 *Confirm Journal Entry*\n\n` +
      `Debit: ${debitLabel} — ${fmt(pending.amount)}\n` +
      `Credit: ${creditLabel} — ${fmt(pending.amount)}\n` +
      `Date: ${pending.date}\n` +
      `${pending.reference ? `Ref: ${pending.reference}\n` : ''}` +
      `Narration: ${pending.narration}\n\n` +
      'Reply *YES* to post or *NO* to cancel.'
  );
}

async function handlePendingScreenshotReply(waUser, text) {
  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();
  const pending = { ...waUser.pendingScreenshot };

  if (lower === 'cancel' || (pending.step !== 'CONFIRM' && lower === 'no')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
    return;
  }

  if (pending.step === 'NEED_DIRECTION') {
    if (lower === 'in' || lower === 'received' || lower === 'deposit') {
      pending.direction = 'IN';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    if (lower === 'out' || lower === 'paid' || lower === 'sent' || lower === 'payment') {
      pending.direction = 'OUT';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *IN*, *OUT*, or *CANCEL*.');
    return;
  }

  if (pending.step === 'NEED_BANK') {
    const bankAcc = await resolveBankAccountReply(trimmed);
    if (!bankAcc || !bankAcc.account) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Bank account not matched. Please reply with the number or exact name (or *CANCEL*).');
      return;
    }
    pending.bankAccountId = String(bankAcc._id);
    pending.bankGlAccountId = String(bankAcc.account._id);
    pending.bankLabel = `${bankAcc.name}${bankAcc.account.code ? ` (${bankAcc.account.code})` : ''}`;
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'NEED_CONTRA') {
    if (lower === 'list') {
      const accounts = await Account.find({ isActive: true }).sort({ code: 1 }).limit(30).lean();
      const lines = accounts.map((a) => `• ${a.code} — ${a.name}`).join('\n');
      await sendWhatsAppMessage(waUser.phoneNumber, `📋 *Accounts:*\n${lines}\n\nReply with account code or name (or *CANCEL*).`);
      return;
    }

    const resolved = await resolveContraAccountReply(trimmed, pending.direction);
    if (!resolved) {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '❌ Account not found or ambiguous. Reply with exact account code/name, *LIST*, or *CANCEL*.'
      );
      return;
    }

    if (String(resolved.account._id) === String(pending.bankGlAccountId)) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Contra account cannot be the same as the bank account.');
      return;
    }

    pending.contraAccountId = String(resolved.account._id);
    pending.contraLabel = `${resolved.account.name} (${resolved.account.code})`;
    if (resolved.partyLabel) {
      pending.narration = `${resolved.partyLabel} | ${pending.narration}`;
    }
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'CONFIRM') {
    if (lower === 'yes' || lower === 'y') {
      await postScreenshotJournal(waUser, pending);
      return;
    }
    if (lower === 'no' || lower === 'n') {
      waUser.pendingScreenshot = null;
      await waUser.save();
      await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to post the journal entry, or *NO* to cancel.');
  }
}

async function postScreenshotJournal(waUser, pending) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  // Atomically claim & clear pendingScreenshot so a rapid double "YES" cannot post twice.
  const claimed = await WhatsAppUser.findOneAndUpdate(
    { _id: waUser._id, 'pendingScreenshot.step': 'CONFIRM' },
    { $set: { pendingScreenshot: null } },
    { new: false }
  );
  if (!claimed) {
    return;
  }
  waUser.pendingScreenshot = null;

  const debitAccountId = pending.direction === 'IN' ? pending.bankGlAccountId : pending.contraAccountId;
  const creditAccountId = pending.direction === 'IN' ? pending.contraAccountId : pending.bankGlAccountId;
  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  try {
    const entry = await withTransaction(async () => {
      return postJournal({
        date: pending.date ? new Date(pending.date) : new Date(),
        sourceType: 'MANUAL',
        reference: pending.reference || '',
        narration: pending.narration || 'WhatsApp bank payment screenshot',
        lines: [
          { account: debitAccountId, debit: pending.amount, credit: 0, memo: pending.narration || '' },
          { account: creditAccountId, debit: 0, credit: pending.amount, memo: pending.narration || '' }
        ],
        createdBy: waUser.erpUserId
      });
    });

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Journal entry posted.\n\nEntry #: ${entry.entryNumber}\nDebit: ${debitLabel} — ${fmt(pending.amount)}\nCredit: ${creditLabel} — ${fmt(pending.amount)}`
    );
  } catch (err) {
    console.error('[whatsapp] screenshot journal post failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Journal entry could not be posted. Please try again.');
  }
}

async function handleAiCommandFallback(waUser, rawText) {
  let aiResult = null;
  try {
    aiResult = await interpretNaturalLanguageCommand(rawText);
  } catch (err) {
    console.error('[whatsapp] AI fallback parse failed:', err);
    return false;
  }

  if (!aiResult?.commandText) return false;

  const parsedCommand = parseCommand(aiResult.commandText);
  if (!parsedCommand || parsedCommand.action === 'LOGOUT') return false;

  if (isReadOnlyAction(parsedCommand.action)) {
    await dispatchLine(waUser, parsedCommand, aiResult.commandText, { skipAiFallback: true });
    return true;
  }

  waUser.pendingAiCommand = {
    commandText: aiResult.commandText,
    summary: aiResult.summary || aiResult.commandText
  };
  waUser.markModified('pendingAiCommand');
  await waUser.save();

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `🤖 *Samjha gaya command:*\n${aiResult.summary}\n\n` +
      `Command: \`${aiResult.commandText}\`\n\n` +
      'Kya main yeh execute kar doon? Reply *YES* ya *NO*.'
  );
  return true;
}

async function handlePendingAiCommandConfirmation(waUser, text) {
  const answer = String(text || '').trim().toLowerCase();

  if (answer === 'yes' || answer === 'y') {
    const claimed = await WhatsAppUser.findOneAndUpdate(
      { _id: waUser._id, pendingAiCommand: { $ne: null } },
      { $set: { pendingAiCommand: null } },
      { new: false }
    );
    const pending = claimed?.pendingAiCommand;
    waUser.pendingAiCommand = null;

    if (!pending?.commandText) return;

    const parsedCommand = parseCommand(pending.commandText);
    if (!parsedCommand) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not execute interpreted command. Please try rephrasing.');
      return;
    }

    await dispatchLine(waUser, parsedCommand, pending.commandText, { skipAiFallback: true });
    return;
  }

  if (answer === 'no' || answer === 'n' || answer === 'cancel') {
    waUser.pendingAiCommand = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. Nothing was changed.');
    return;
  }

  await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to execute, or *NO* to cancel.');
}

async function handleReportAgedReceivables(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeAgedReceivables({});
  if (!result.rows.length) {
    await sendWhatsAppMessage(waUser.phoneNumber, '✅ No outstanding receivables.');
    return;
  }

  const buckets = {};
  let total = 0;
  for (const r of result.rows) {
    buckets[r.bucket] = (buckets[r.bucket] || 0) + r.balanceDue;
    total += r.balanceDue;
  }
  const bucketLines = Object.entries(buckets).map(([b, amt]) => `${b}: ${fmt(amt)}`).join('\n');
  const sortedRows = [...result.rows].sort((a, b) => b.balanceDue - a.balanceDue);
  const top = sortedRows
    .slice(0, 5)
    .map((r) => `• ${r.customer} — ${r.invoiceNumber}: ${fmt(r.balanceDue)} (${r.daysOverdue}d overdue)`)
    .join('\n');

  const asOf = `As of ${humanDate(new Date())}`;
  const textBody =
    `📊 *Aged Receivables*\n${asOf}\n\n` +
    `Total outstanding: ${fmt(total)}\n\n${bucketLines}\n\n` +
    `Top overdue:\n${top}`;

  const spec = {
    title: 'Aged Receivables',
    subtitle: asOf,
    sections: [
      { lines: [`Total outstanding: ${fmt(total)}`, ...Object.entries(buckets).map(([b, amt]) => `${b}: ${fmt(amt)}`)] },
      { columns: ['Customer', 'Invoice', 'Due Date', 'Balance Due', 'Days Overdue', 'Bucket'], rows: sortedRows.map((r) => [r.customer, r.invoiceNumber, humanDate(r.dueDate), fmt(r.balanceDue), r.daysOverdue, r.bucket]) }
    ]
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesPL(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesProfitLoss({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Profit & Loss*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netSale || 0)}\n` +
    `COGS: ${fmt(s.cogs || 0)}\n` +
    `Gross Profit: *${fmt(s.grossProfit || 0)}* (${s.marginPct || 0}%)`;

  const spec = {
    title: 'Sales Profit & Loss',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netSale || 0)}`,
          `COGS: ${fmt(s.cogs || 0)}`,
          `Gross Profit: ${fmt(s.grossProfit || 0)} (${s.marginPct || 0}%)`
        ]
      },
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.netSale),
              fmt(p.cogs),
              fmt(p.grossProfit),
              `${p.marginPct}%`
            ])
          }
        : null,
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.netSale),
              fmt(c.cogs),
              fmt(c.grossProfit),
              `${c.marginPct}%`
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Summary*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Sales Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.grandTotal),
              fmt(c.amountPaid),
              fmt(c.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Price', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgPrice),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportPurchaseSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computePurchaseSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Purchase Summary*\n${range}\n\n` +
    `Bills: ${s.billCount || 0}\n` +
    `Net Purchases: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Purchase Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Bills: ${s.billCount || 0}`,
          `Net Purchases: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.supplierRows?.length
        ? {
            heading: 'By Supplier',
            columns: ['Supplier', 'Bills', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.supplierRows.map((sup) => [
              sup.supplierName || '',
              sup.billCount,
              fmt(sup.grandTotal),
              fmt(sup.amountPaid),
              fmt(sup.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Cost', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgCost),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

function buildScreenshotNarration(extracted, partyLabel, caption) {
  const parts = [];
  if (caption) parts.push(caption.trim());
  else if (extracted.purpose) parts.push(extracted.purpose);

  if (partyLabel) parts.push(partyLabel);
  else if (extracted.direction === 'OUT' && extracted.receiverTitle) parts.push(`To: ${extracted.receiverTitle}`);
  else if (extracted.direction === 'IN' && extracted.senderTitle) parts.push(`From: ${extracted.senderTitle}`);

  if (extracted.reference) parts.push(`Ref: ${extracted.reference}`);
  return parts.join(' | ') || 'WhatsApp bank payment screenshot';
}

async function handlePaymentScreenshot(waUser, mediaId, caption) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  const media = await downloadWhatsAppMedia(mediaId);
  if (!media.ok) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ Could not download screenshot: ${media.error}`);
    return;
  }

  let extracted;
  try {
    extracted = await extractPaymentFromScreenshot(media.buffer, media.mimeType, caption);
  } catch (err) {
    console.error('[whatsapp] screenshot parse failed:', err);
    if (err.code === 'MISSING_API_KEY') {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '⚠️ Gemini API key is not set yet. Please add GEMINI_API_KEY in backend/.env to read screenshots.'
      );
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not read payment details from this screenshot. Please try a clearer image.');
    return;
  }

  if (!extracted.isPaymentScreenshot || !(extracted.amount > 0)) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      '❌ No valid bank payment amount was found in this image. Please send a clear bank transfer screenshot.'
    );
    return;
  }

  const matched = await matchAccountsForScreenshot(extracted, caption);

  if (matched.allBankAccounts.length === 0) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ No active Bank/Cash accounts exist in the ERP yet. Please create one first.');
    return;
  }

  const pending = {
    step: null,
    amount: extracted.amount,
    date: extracted.date || new Date().toISOString().slice(0, 10),
    direction: matched.direction,
    reference: extracted.reference || '',
    narration: buildScreenshotNarration(
      { ...extracted, direction: matched.direction },
      matched.matchedPartyLabel,
      caption
    ),
    bankAccountId: matched.bankAccount ? String(matched.bankAccount._id) : null,
    bankGlAccountId: matched.bankAccount?.account ? String(matched.bankAccount.account._id) : null,
    bankLabel: matched.bankAccount
      ? `${matched.bankAccount.name}${matched.bankAccount.account?.code ? ` (${matched.bankAccount.account.code})` : ''}`
      : '',
    contraAccountId: matched.contraAccount ? String(matched.contraAccount._id) : null,
    contraLabel: matched.contraAccount ? `${matched.contraAccount.name} (${matched.contraAccount.code})` : '',
    partyLabel: matched.matchedPartyLabel || ''
  };

  await advanceScreenshotFlow(waUser, pending);
}

async function advanceScreenshotFlow(waUser, pending) {
  if (pending.direction !== 'IN' && pending.direction !== 'OUT') {
    pending.step = 'NEED_DIRECTION';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read*\nAmount: ${fmt(pending.amount)}\nDate: ${pending.date}${pending.reference ? `\nRef: ${pending.reference}` : ''}\n\n` +
        'Is this money *IN* (received) or *OUT* (paid)?\nReply *IN*, *OUT*, or *CANCEL*.'
    );
    return;
  }

  if (!pending.bankGlAccountId) {
    const bankAccounts = await BankAccount.find({ isActive: true }).populate('account').sort({ name: 1 });
    pending.step = 'NEED_BANK';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    const listText = bankAccounts
      .map((b, idx) => `${idx + 1}. ${b.name}${b.bankName ? ` (${b.bankName})` : ''}`)
      .join('\n');

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        `Bank account auto-detect nahi ho saka. Yeh kis bank account se hai?\n${listText}\n\n` +
        'Reply with the number or bank name (or *CANCEL*).'
    );
    return;
  }

  if (!pending.contraAccountId) {
    pending.step = 'NEED_CONTRA';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Bank: ${pending.bankLabel}\n` +
        `Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        'Yeh kis account se hogi? (Account name, code, customer, ya supplier ka naam likhein — ya *LIST* likhein accounts dekhne ke liye, ya *CANCEL*)'
    );
    return;
  }

  pending.step = 'CONFIRM';
  waUser.pendingScreenshot = pending;
  waUser.markModified('pendingScreenshot');
  await waUser.save();

  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `📝 *Confirm Journal Entry*\n\n` +
      `Debit: ${debitLabel} — ${fmt(pending.amount)}\n` +
      `Credit: ${creditLabel} — ${fmt(pending.amount)}\n` +
      `Date: ${pending.date}\n` +
      `${pending.reference ? `Ref: ${pending.reference}\n` : ''}` +
      `Narration: ${pending.narration}\n\n` +
      'Reply *YES* to post or *NO* to cancel.'
  );
}

async function handlePendingScreenshotReply(waUser, text) {
  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();
  const pending = { ...waUser.pendingScreenshot };

  if (lower === 'cancel' || (pending.step !== 'CONFIRM' && lower === 'no')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
    return;
  }

  if (pending.step === 'NEED_DIRECTION') {
    if (lower === 'in' || lower === 'received' || lower === 'deposit') {
      pending.direction = 'IN';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    if (lower === 'out' || lower === 'paid' || lower === 'sent' || lower === 'payment') {
      pending.direction = 'OUT';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *IN*, *OUT*, or *CANCEL*.');
    return;
  }

  if (pending.step === 'NEED_BANK') {
    const bankAcc = await resolveBankAccountReply(trimmed);
    if (!bankAcc || !bankAcc.account) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Bank account not matched. Please reply with the number or exact name (or *CANCEL*).');
      return;
    }
    pending.bankAccountId = String(bankAcc._id);
    pending.bankGlAccountId = String(bankAcc.account._id);
    pending.bankLabel = `${bankAcc.name}${bankAcc.account.code ? ` (${bankAcc.account.code})` : ''}`;
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'NEED_CONTRA') {
    if (lower === 'list') {
      const accounts = await Account.find({ isActive: true }).sort({ code: 1 }).limit(30).lean();
      const lines = accounts.map((a) => `• ${a.code} — ${a.name}`).join('\n');
      await sendWhatsAppMessage(waUser.phoneNumber, `📋 *Accounts:*\n${lines}\n\nReply with account code or name (or *CANCEL*).`);
      return;
    }

    const resolved = await resolveContraAccountReply(trimmed, pending.direction);
    if (!resolved) {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '❌ Account not found or ambiguous. Reply with exact account code/name, *LIST*, or *CANCEL*.'
      );
      return;
    }

    if (String(resolved.account._id) === String(pending.bankGlAccountId)) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Contra account cannot be the same as the bank account.');
      return;
    }

    pending.contraAccountId = String(resolved.account._id);
    pending.contraLabel = `${resolved.account.name} (${resolved.account.code})`;
    if (resolved.partyLabel) {
      pending.narration = `${resolved.partyLabel} | ${pending.narration}`;
    }
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'CONFIRM') {
    if (lower === 'yes' || lower === 'y') {
      await postScreenshotJournal(waUser, pending);
      return;
    }
    if (lower === 'no' || lower === 'n') {
      waUser.pendingScreenshot = null;
      await waUser.save();
      await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to post the journal entry, or *NO* to cancel.');
  }
}

async function postScreenshotJournal(waUser, pending) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  // Atomically claim & clear pendingScreenshot so a rapid double "YES" cannot post twice.
  const claimed = await WhatsAppUser.findOneAndUpdate(
    { _id: waUser._id, 'pendingScreenshot.step': 'CONFIRM' },
    { $set: { pendingScreenshot: null } },
    { new: false }
  );
  if (!claimed) {
    return;
  }
  waUser.pendingScreenshot = null;

  const debitAccountId = pending.direction === 'IN' ? pending.bankGlAccountId : pending.contraAccountId;
  const creditAccountId = pending.direction === 'IN' ? pending.contraAccountId : pending.bankGlAccountId;
  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  try {
    const entry = await withTransaction(async () => {
      return postJournal({
        date: pending.date ? new Date(pending.date) : new Date(),
        sourceType: 'MANUAL',
        reference: pending.reference || '',
        narration: pending.narration || 'WhatsApp bank payment screenshot',
        lines: [
          { account: debitAccountId, debit: pending.amount, credit: 0, memo: pending.narration || '' },
          { account: creditAccountId, debit: 0, credit: pending.amount, memo: pending.narration || '' }
        ],
        createdBy: waUser.erpUserId
      });
    });

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Journal entry posted.\n\nEntry #: ${entry.entryNumber}\nDebit: ${debitLabel} — ${fmt(pending.amount)}\nCredit: ${creditLabel} — ${fmt(pending.amount)}`
    );
  } catch (err) {
    console.error('[whatsapp] screenshot journal post failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Journal entry could not be posted. Please try again.');
  }
}

async function handleAiCommandFallback(waUser, rawText) {
  let aiResult = null;
  try {
    aiResult = await interpretNaturalLanguageCommand(rawText);
  } catch (err) {
    console.error('[whatsapp] AI fallback parse failed:', err);
    return false;
  }

  if (!aiResult?.commandText) return false;

  const parsedCommand = parseCommand(aiResult.commandText);
  if (!parsedCommand || parsedCommand.action === 'LOGOUT') return false;

  if (isReadOnlyAction(parsedCommand.action)) {
    await dispatchLine(waUser, parsedCommand, aiResult.commandText, { skipAiFallback: true });
    return true;
  }

  waUser.pendingAiCommand = {
    commandText: aiResult.commandText,
    summary: aiResult.summary || aiResult.commandText
  };
  waUser.markModified('pendingAiCommand');
  await waUser.save();

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `🤖 *Samjha gaya command:*\n${aiResult.summary}\n\n` +
      `Command: \`${aiResult.commandText}\`\n\n` +
      'Kya main yeh execute kar doon? Reply *YES* ya *NO*.'
  );
  return true;
}

async function handlePendingAiCommandConfirmation(waUser, text) {
  const answer = String(text || '').trim().toLowerCase();

  if (answer === 'yes' || answer === 'y') {
    const claimed = await WhatsAppUser.findOneAndUpdate(
      { _id: waUser._id, pendingAiCommand: { $ne: null } },
      { $set: { pendingAiCommand: null } },
      { new: false }
    );
    const pending = claimed?.pendingAiCommand;
    waUser.pendingAiCommand = null;

    if (!pending?.commandText) return;

    const parsedCommand = parseCommand(pending.commandText);
    if (!parsedCommand) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not execute interpreted command. Please try rephrasing.');
      return;
    }

    await dispatchLine(waUser, parsedCommand, pending.commandText, { skipAiFallback: true });
    return;
  }

  if (answer === 'no' || answer === 'n' || answer === 'cancel') {
    waUser.pendingAiCommand = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. Nothing was changed.');
    return;
  }

  await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to execute, or *NO* to cancel.');
}

async function handleReportAgedPayables(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeAgedPayables({});
  if (!result.rows.length) {
    await sendWhatsAppMessage(waUser.phoneNumber, '✅ No outstanding payables.');
    return;
  }

  const buckets = {};
  let total = 0;
  for (const r of result.rows) {
    buckets[r.bucket] = (buckets[r.bucket] || 0) + r.balanceDue;
    total += r.balanceDue;
  }
  const bucketLines = Object.entries(buckets).map(([b, amt]) => `${b}: ${fmt(amt)}`).join('\n');
  const sortedRows = [...result.rows].sort((a, b) => b.balanceDue - a.balanceDue);
  const top = sortedRows
    .slice(0, 5)
    .map((r) => `• ${r.supplier} — ${r.billNumber}: ${fmt(r.balanceDue)} (${r.daysOverdue}d overdue)`)
    .join('\n');

  const asOf = `As of ${humanDate(new Date())}`;
  const textBody =
    `📊 *Aged Payables*\n${asOf}\n\n` +
    `Total outstanding: ${fmt(total)}\n\n${bucketLines}\n\n` +
    `Top overdue:\n${top}`;

  const spec = {
    title: 'Aged Payables',
    subtitle: asOf,
    sections: [
      { lines: [`Total outstanding: ${fmt(total)}`, ...Object.entries(buckets).map(([b, amt]) => `${b}: ${fmt(amt)}`)] },
      { columns: ['Supplier', 'Bill', 'Due Date', 'Balance Due', 'Days Overdue', 'Bucket'], rows: sortedRows.map((r) => [r.supplier, r.billNumber, humanDate(r.dueDate), fmt(r.balanceDue), r.daysOverdue, r.bucket]) }
    ]
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesPL(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesProfitLoss({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Profit & Loss*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netSale || 0)}\n` +
    `COGS: ${fmt(s.cogs || 0)}\n` +
    `Gross Profit: *${fmt(s.grossProfit || 0)}* (${s.marginPct || 0}%)`;

  const spec = {
    title: 'Sales Profit & Loss',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netSale || 0)}`,
          `COGS: ${fmt(s.cogs || 0)}`,
          `Gross Profit: ${fmt(s.grossProfit || 0)} (${s.marginPct || 0}%)`
        ]
      },
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.netSale),
              fmt(p.cogs),
              fmt(p.grossProfit),
              `${p.marginPct}%`
            ])
          }
        : null,
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.netSale),
              fmt(c.cogs),
              fmt(c.grossProfit),
              `${c.marginPct}%`
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Summary*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Sales Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.grandTotal),
              fmt(c.amountPaid),
              fmt(c.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Price', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgPrice),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportPurchaseSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computePurchaseSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Purchase Summary*\n${range}\n\n` +
    `Bills: ${s.billCount || 0}\n` +
    `Net Purchases: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Purchase Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Bills: ${s.billCount || 0}`,
          `Net Purchases: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.supplierRows?.length
        ? {
            heading: 'By Supplier',
            columns: ['Supplier', 'Bills', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.supplierRows.map((sup) => [
              sup.supplierName || '',
              sup.billCount,
              fmt(sup.grandTotal),
              fmt(sup.amountPaid),
              fmt(sup.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Cost', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgCost),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

function buildScreenshotNarration(extracted, partyLabel, caption) {
  const parts = [];
  if (caption) parts.push(caption.trim());
  else if (extracted.purpose) parts.push(extracted.purpose);

  if (partyLabel) parts.push(partyLabel);
  else if (extracted.direction === 'OUT' && extracted.receiverTitle) parts.push(`To: ${extracted.receiverTitle}`);
  else if (extracted.direction === 'IN' && extracted.senderTitle) parts.push(`From: ${extracted.senderTitle}`);

  if (extracted.reference) parts.push(`Ref: ${extracted.reference}`);
  return parts.join(' | ') || 'WhatsApp bank payment screenshot';
}

async function handlePaymentScreenshot(waUser, mediaId, caption) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  const media = await downloadWhatsAppMedia(mediaId);
  if (!media.ok) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ Could not download screenshot: ${media.error}`);
    return;
  }

  let extracted;
  try {
    extracted = await extractPaymentFromScreenshot(media.buffer, media.mimeType, caption);
  } catch (err) {
    console.error('[whatsapp] screenshot parse failed:', err);
    if (err.code === 'MISSING_API_KEY') {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '⚠️ Gemini API key is not set yet. Please add GEMINI_API_KEY in backend/.env to read screenshots.'
      );
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not read payment details from this screenshot. Please try a clearer image.');
    return;
  }

  if (!extracted.isPaymentScreenshot || !(extracted.amount > 0)) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      '❌ No valid bank payment amount was found in this image. Please send a clear bank transfer screenshot.'
    );
    return;
  }

  const matched = await matchAccountsForScreenshot(extracted, caption);

  if (matched.allBankAccounts.length === 0) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ No active Bank/Cash accounts exist in the ERP yet. Please create one first.');
    return;
  }

  const pending = {
    step: null,
    amount: extracted.amount,
    date: extracted.date || new Date().toISOString().slice(0, 10),
    direction: matched.direction,
    reference: extracted.reference || '',
    narration: buildScreenshotNarration(
      { ...extracted, direction: matched.direction },
      matched.matchedPartyLabel,
      caption
    ),
    bankAccountId: matched.bankAccount ? String(matched.bankAccount._id) : null,
    bankGlAccountId: matched.bankAccount?.account ? String(matched.bankAccount.account._id) : null,
    bankLabel: matched.bankAccount
      ? `${matched.bankAccount.name}${matched.bankAccount.account?.code ? ` (${matched.bankAccount.account.code})` : ''}`
      : '',
    contraAccountId: matched.contraAccount ? String(matched.contraAccount._id) : null,
    contraLabel: matched.contraAccount ? `${matched.contraAccount.name} (${matched.contraAccount.code})` : '',
    partyLabel: matched.matchedPartyLabel || ''
  };

  await advanceScreenshotFlow(waUser, pending);
}

async function advanceScreenshotFlow(waUser, pending) {
  if (pending.direction !== 'IN' && pending.direction !== 'OUT') {
    pending.step = 'NEED_DIRECTION';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read*\nAmount: ${fmt(pending.amount)}\nDate: ${pending.date}${pending.reference ? `\nRef: ${pending.reference}` : ''}\n\n` +
        'Is this money *IN* (received) or *OUT* (paid)?\nReply *IN*, *OUT*, or *CANCEL*.'
    );
    return;
  }

  if (!pending.bankGlAccountId) {
    const bankAccounts = await BankAccount.find({ isActive: true }).populate('account').sort({ name: 1 });
    pending.step = 'NEED_BANK';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    const listText = bankAccounts
      .map((b, idx) => `${idx + 1}. ${b.name}${b.bankName ? ` (${b.bankName})` : ''}`)
      .join('\n');

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        `Bank account auto-detect nahi ho saka. Yeh kis bank account se hai?\n${listText}\n\n` +
        'Reply with the number or bank name (or *CANCEL*).'
    );
    return;
  }

  if (!pending.contraAccountId) {
    pending.step = 'NEED_CONTRA';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Bank: ${pending.bankLabel}\n` +
        `Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        'Yeh kis account se hogi? (Account name, code, customer, ya supplier ka naam likhein — ya *LIST* likhein accounts dekhne ke liye, ya *CANCEL*)'
    );
    return;
  }

  pending.step = 'CONFIRM';
  waUser.pendingScreenshot = pending;
  waUser.markModified('pendingScreenshot');
  await waUser.save();

  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `📝 *Confirm Journal Entry*\n\n` +
      `Debit: ${debitLabel} — ${fmt(pending.amount)}\n` +
      `Credit: ${creditLabel} — ${fmt(pending.amount)}\n` +
      `Date: ${pending.date}\n` +
      `${pending.reference ? `Ref: ${pending.reference}\n` : ''}` +
      `Narration: ${pending.narration}\n\n` +
      'Reply *YES* to post or *NO* to cancel.'
  );
}

async function handlePendingScreenshotReply(waUser, text) {
  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();
  const pending = { ...waUser.pendingScreenshot };

  if (lower === 'cancel' || (pending.step !== 'CONFIRM' && lower === 'no')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
    return;
  }

  if (pending.step === 'NEED_DIRECTION') {
    if (lower === 'in' || lower === 'received' || lower === 'deposit') {
      pending.direction = 'IN';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    if (lower === 'out' || lower === 'paid' || lower === 'sent' || lower === 'payment') {
      pending.direction = 'OUT';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *IN*, *OUT*, or *CANCEL*.');
    return;
  }

  if (pending.step === 'NEED_BANK') {
    const bankAcc = await resolveBankAccountReply(trimmed);
    if (!bankAcc || !bankAcc.account) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Bank account not matched. Please reply with the number or exact name (or *CANCEL*).');
      return;
    }
    pending.bankAccountId = String(bankAcc._id);
    pending.bankGlAccountId = String(bankAcc.account._id);
    pending.bankLabel = `${bankAcc.name}${bankAcc.account.code ? ` (${bankAcc.account.code})` : ''}`;
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'NEED_CONTRA') {
    if (lower === 'list') {
      const accounts = await Account.find({ isActive: true }).sort({ code: 1 }).limit(30).lean();
      const lines = accounts.map((a) => `• ${a.code} — ${a.name}`).join('\n');
      await sendWhatsAppMessage(waUser.phoneNumber, `📋 *Accounts:*\n${lines}\n\nReply with account code or name (or *CANCEL*).`);
      return;
    }

    const resolved = await resolveContraAccountReply(trimmed, pending.direction);
    if (!resolved) {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '❌ Account not found or ambiguous. Reply with exact account code/name, *LIST*, or *CANCEL*.'
      );
      return;
    }

    if (String(resolved.account._id) === String(pending.bankGlAccountId)) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Contra account cannot be the same as the bank account.');
      return;
    }

    pending.contraAccountId = String(resolved.account._id);
    pending.contraLabel = `${resolved.account.name} (${resolved.account.code})`;
    if (resolved.partyLabel) {
      pending.narration = `${resolved.partyLabel} | ${pending.narration}`;
    }
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'CONFIRM') {
    if (lower === 'yes' || lower === 'y') {
      await postScreenshotJournal(waUser, pending);
      return;
    }
    if (lower === 'no' || lower === 'n') {
      waUser.pendingScreenshot = null;
      await waUser.save();
      await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to post the journal entry, or *NO* to cancel.');
  }
}

async function postScreenshotJournal(waUser, pending) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  // Atomically claim & clear pendingScreenshot so a rapid double "YES" cannot post twice.
  const claimed = await WhatsAppUser.findOneAndUpdate(
    { _id: waUser._id, 'pendingScreenshot.step': 'CONFIRM' },
    { $set: { pendingScreenshot: null } },
    { new: false }
  );
  if (!claimed) {
    return;
  }
  waUser.pendingScreenshot = null;

  const debitAccountId = pending.direction === 'IN' ? pending.bankGlAccountId : pending.contraAccountId;
  const creditAccountId = pending.direction === 'IN' ? pending.contraAccountId : pending.bankGlAccountId;
  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  try {
    const entry = await withTransaction(async () => {
      return postJournal({
        date: pending.date ? new Date(pending.date) : new Date(),
        sourceType: 'MANUAL',
        reference: pending.reference || '',
        narration: pending.narration || 'WhatsApp bank payment screenshot',
        lines: [
          { account: debitAccountId, debit: pending.amount, credit: 0, memo: pending.narration || '' },
          { account: creditAccountId, debit: 0, credit: pending.amount, memo: pending.narration || '' }
        ],
        createdBy: waUser.erpUserId
      });
    });

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Journal entry posted.\n\nEntry #: ${entry.entryNumber}\nDebit: ${debitLabel} — ${fmt(pending.amount)}\nCredit: ${creditLabel} — ${fmt(pending.amount)}`
    );
  } catch (err) {
    console.error('[whatsapp] screenshot journal post failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Journal entry could not be posted. Please try again.');
  }
}

async function handleAiCommandFallback(waUser, rawText) {
  let aiResult = null;
  try {
    aiResult = await interpretNaturalLanguageCommand(rawText);
  } catch (err) {
    console.error('[whatsapp] AI fallback parse failed:', err);
    return false;
  }

  if (!aiResult?.commandText) return false;

  const parsedCommand = parseCommand(aiResult.commandText);
  if (!parsedCommand || parsedCommand.action === 'LOGOUT') return false;

  if (isReadOnlyAction(parsedCommand.action)) {
    await dispatchLine(waUser, parsedCommand, aiResult.commandText, { skipAiFallback: true });
    return true;
  }

  waUser.pendingAiCommand = {
    commandText: aiResult.commandText,
    summary: aiResult.summary || aiResult.commandText
  };
  waUser.markModified('pendingAiCommand');
  await waUser.save();

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `🤖 *Samjha gaya command:*\n${aiResult.summary}\n\n` +
      `Command: \`${aiResult.commandText}\`\n\n` +
      'Kya main yeh execute kar doon? Reply *YES* ya *NO*.'
  );
  return true;
}

async function handlePendingAiCommandConfirmation(waUser, text) {
  const answer = String(text || '').trim().toLowerCase();

  if (answer === 'yes' || answer === 'y') {
    const claimed = await WhatsAppUser.findOneAndUpdate(
      { _id: waUser._id, pendingAiCommand: { $ne: null } },
      { $set: { pendingAiCommand: null } },
      { new: false }
    );
    const pending = claimed?.pendingAiCommand;
    waUser.pendingAiCommand = null;

    if (!pending?.commandText) return;

    const parsedCommand = parseCommand(pending.commandText);
    if (!parsedCommand) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not execute interpreted command. Please try rephrasing.');
      return;
    }

    await dispatchLine(waUser, parsedCommand, pending.commandText, { skipAiFallback: true });
    return;
  }

  if (answer === 'no' || answer === 'n' || answer === 'cancel') {
    waUser.pendingAiCommand = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. Nothing was changed.');
    return;
  }

  await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to execute, or *NO* to cancel.');
}

async function handleReportPendingOrders(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const rows = await computePendingOrders({});
  if (!rows.length) {
    await sendWhatsAppMessage(waUser.phoneNumber, '✅ No pending orders.');
    return;
  }

  const total = rows.reduce((s, r) => s + r.balanceDue, 0);
  const top = rows
    .slice(0, 5)
    .map((r) => `• ${r.orderNumber} — ${r.customer}: ${fmt(r.balanceDue)}`)
    .join('\n');

  const textBody =
    `📦 *Pending Orders*\n\n` +
    `Count: ${rows.length}\n` +
    `Total balance due: ${fmt(total)}\n\n${top}`;

  const spec = {
    title: 'Pending Orders',
    subtitle: `As of ${humanDate(new Date())}`,
    sections: [
      { lines: [`Count: ${rows.length}`, `Total balance due: ${fmt(total)}`] },
      { columns: ['Order #', 'Customer', 'Date', 'Due Date', 'Status', 'Grand Total', 'Invoiced', 'Balance Due'], rows: rows.map((r) => [r.orderNumber, r.customer, humanDate(r.date), humanDate(r.dueDate), r.status, fmt(r.grandTotal), fmt(r.amountInvoiced), fmt(r.balanceDue)]) }
    ]
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesPL(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesProfitLoss({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Profit & Loss*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netSale || 0)}\n` +
    `COGS: ${fmt(s.cogs || 0)}\n` +
    `Gross Profit: *${fmt(s.grossProfit || 0)}* (${s.marginPct || 0}%)`;

  const spec = {
    title: 'Sales Profit & Loss',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netSale || 0)}`,
          `COGS: ${fmt(s.cogs || 0)}`,
          `Gross Profit: ${fmt(s.grossProfit || 0)} (${s.marginPct || 0}%)`
        ]
      },
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.netSale),
              fmt(p.cogs),
              fmt(p.grossProfit),
              `${p.marginPct}%`
            ])
          }
        : null,
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.netSale),
              fmt(c.cogs),
              fmt(c.grossProfit),
              `${c.marginPct}%`
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Summary*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Sales Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.grandTotal),
              fmt(c.amountPaid),
              fmt(c.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Price', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgPrice),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportPurchaseSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computePurchaseSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Purchase Summary*\n${range}\n\n` +
    `Bills: ${s.billCount || 0}\n` +
    `Net Purchases: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Purchase Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Bills: ${s.billCount || 0}`,
          `Net Purchases: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.supplierRows?.length
        ? {
            heading: 'By Supplier',
            columns: ['Supplier', 'Bills', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.supplierRows.map((sup) => [
              sup.supplierName || '',
              sup.billCount,
              fmt(sup.grandTotal),
              fmt(sup.amountPaid),
              fmt(sup.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Cost', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgCost),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

function buildScreenshotNarration(extracted, partyLabel, caption) {
  const parts = [];
  if (caption) parts.push(caption.trim());
  else if (extracted.purpose) parts.push(extracted.purpose);

  if (partyLabel) parts.push(partyLabel);
  else if (extracted.direction === 'OUT' && extracted.receiverTitle) parts.push(`To: ${extracted.receiverTitle}`);
  else if (extracted.direction === 'IN' && extracted.senderTitle) parts.push(`From: ${extracted.senderTitle}`);

  if (extracted.reference) parts.push(`Ref: ${extracted.reference}`);
  return parts.join(' | ') || 'WhatsApp bank payment screenshot';
}

async function handlePaymentScreenshot(waUser, mediaId, caption) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  const media = await downloadWhatsAppMedia(mediaId);
  if (!media.ok) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ Could not download screenshot: ${media.error}`);
    return;
  }

  let extracted;
  try {
    extracted = await extractPaymentFromScreenshot(media.buffer, media.mimeType, caption);
  } catch (err) {
    console.error('[whatsapp] screenshot parse failed:', err);
    if (err.code === 'MISSING_API_KEY') {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '⚠️ Gemini API key is not set yet. Please add GEMINI_API_KEY in backend/.env to read screenshots.'
      );
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not read payment details from this screenshot. Please try a clearer image.');
    return;
  }

  if (!extracted.isPaymentScreenshot || !(extracted.amount > 0)) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      '❌ No valid bank payment amount was found in this image. Please send a clear bank transfer screenshot.'
    );
    return;
  }

  const matched = await matchAccountsForScreenshot(extracted, caption);

  if (matched.allBankAccounts.length === 0) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ No active Bank/Cash accounts exist in the ERP yet. Please create one first.');
    return;
  }

  const pending = {
    step: null,
    amount: extracted.amount,
    date: extracted.date || new Date().toISOString().slice(0, 10),
    direction: matched.direction,
    reference: extracted.reference || '',
    narration: buildScreenshotNarration(
      { ...extracted, direction: matched.direction },
      matched.matchedPartyLabel,
      caption
    ),
    bankAccountId: matched.bankAccount ? String(matched.bankAccount._id) : null,
    bankGlAccountId: matched.bankAccount?.account ? String(matched.bankAccount.account._id) : null,
    bankLabel: matched.bankAccount
      ? `${matched.bankAccount.name}${matched.bankAccount.account?.code ? ` (${matched.bankAccount.account.code})` : ''}`
      : '',
    contraAccountId: matched.contraAccount ? String(matched.contraAccount._id) : null,
    contraLabel: matched.contraAccount ? `${matched.contraAccount.name} (${matched.contraAccount.code})` : '',
    partyLabel: matched.matchedPartyLabel || ''
  };

  await advanceScreenshotFlow(waUser, pending);
}

async function advanceScreenshotFlow(waUser, pending) {
  if (pending.direction !== 'IN' && pending.direction !== 'OUT') {
    pending.step = 'NEED_DIRECTION';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read*\nAmount: ${fmt(pending.amount)}\nDate: ${pending.date}${pending.reference ? `\nRef: ${pending.reference}` : ''}\n\n` +
        'Is this money *IN* (received) or *OUT* (paid)?\nReply *IN*, *OUT*, or *CANCEL*.'
    );
    return;
  }

  if (!pending.bankGlAccountId) {
    const bankAccounts = await BankAccount.find({ isActive: true }).populate('account').sort({ name: 1 });
    pending.step = 'NEED_BANK';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    const listText = bankAccounts
      .map((b, idx) => `${idx + 1}. ${b.name}${b.bankName ? ` (${b.bankName})` : ''}`)
      .join('\n');

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        `Bank account auto-detect nahi ho saka. Yeh kis bank account se hai?\n${listText}\n\n` +
        'Reply with the number or bank name (or *CANCEL*).'
    );
    return;
  }

  if (!pending.contraAccountId) {
    pending.step = 'NEED_CONTRA';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Bank: ${pending.bankLabel}\n` +
        `Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        'Yeh kis account se hogi? (Account name, code, customer, ya supplier ka naam likhein — ya *LIST* likhein accounts dekhne ke liye, ya *CANCEL*)'
    );
    return;
  }

  pending.step = 'CONFIRM';
  waUser.pendingScreenshot = pending;
  waUser.markModified('pendingScreenshot');
  await waUser.save();

  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `📝 *Confirm Journal Entry*\n\n` +
      `Debit: ${debitLabel} — ${fmt(pending.amount)}\n` +
      `Credit: ${creditLabel} — ${fmt(pending.amount)}\n` +
      `Date: ${pending.date}\n` +
      `${pending.reference ? `Ref: ${pending.reference}\n` : ''}` +
      `Narration: ${pending.narration}\n\n` +
      'Reply *YES* to post or *NO* to cancel.'
  );
}

async function handlePendingScreenshotReply(waUser, text) {
  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();
  const pending = { ...waUser.pendingScreenshot };

  if (lower === 'cancel' || (pending.step !== 'CONFIRM' && lower === 'no')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
    return;
  }

  if (pending.step === 'NEED_DIRECTION') {
    if (lower === 'in' || lower === 'received' || lower === 'deposit') {
      pending.direction = 'IN';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    if (lower === 'out' || lower === 'paid' || lower === 'sent' || lower === 'payment') {
      pending.direction = 'OUT';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *IN*, *OUT*, or *CANCEL*.');
    return;
  }

  if (pending.step === 'NEED_BANK') {
    const bankAcc = await resolveBankAccountReply(trimmed);
    if (!bankAcc || !bankAcc.account) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Bank account not matched. Please reply with the number or exact name (or *CANCEL*).');
      return;
    }
    pending.bankAccountId = String(bankAcc._id);
    pending.bankGlAccountId = String(bankAcc.account._id);
    pending.bankLabel = `${bankAcc.name}${bankAcc.account.code ? ` (${bankAcc.account.code})` : ''}`;
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'NEED_CONTRA') {
    if (lower === 'list') {
      const accounts = await Account.find({ isActive: true }).sort({ code: 1 }).limit(30).lean();
      const lines = accounts.map((a) => `• ${a.code} — ${a.name}`).join('\n');
      await sendWhatsAppMessage(waUser.phoneNumber, `📋 *Accounts:*\n${lines}\n\nReply with account code or name (or *CANCEL*).`);
      return;
    }

    const resolved = await resolveContraAccountReply(trimmed, pending.direction);
    if (!resolved) {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '❌ Account not found or ambiguous. Reply with exact account code/name, *LIST*, or *CANCEL*.'
      );
      return;
    }

    if (String(resolved.account._id) === String(pending.bankGlAccountId)) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Contra account cannot be the same as the bank account.');
      return;
    }

    pending.contraAccountId = String(resolved.account._id);
    pending.contraLabel = `${resolved.account.name} (${resolved.account.code})`;
    if (resolved.partyLabel) {
      pending.narration = `${resolved.partyLabel} | ${pending.narration}`;
    }
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'CONFIRM') {
    if (lower === 'yes' || lower === 'y') {
      await postScreenshotJournal(waUser, pending);
      return;
    }
    if (lower === 'no' || lower === 'n') {
      waUser.pendingScreenshot = null;
      await waUser.save();
      await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to post the journal entry, or *NO* to cancel.');
  }
}

async function postScreenshotJournal(waUser, pending) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  // Atomically claim & clear pendingScreenshot so a rapid double "YES" cannot post twice.
  const claimed = await WhatsAppUser.findOneAndUpdate(
    { _id: waUser._id, 'pendingScreenshot.step': 'CONFIRM' },
    { $set: { pendingScreenshot: null } },
    { new: false }
  );
  if (!claimed) {
    return;
  }
  waUser.pendingScreenshot = null;

  const debitAccountId = pending.direction === 'IN' ? pending.bankGlAccountId : pending.contraAccountId;
  const creditAccountId = pending.direction === 'IN' ? pending.contraAccountId : pending.bankGlAccountId;
  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  try {
    const entry = await withTransaction(async () => {
      return postJournal({
        date: pending.date ? new Date(pending.date) : new Date(),
        sourceType: 'MANUAL',
        reference: pending.reference || '',
        narration: pending.narration || 'WhatsApp bank payment screenshot',
        lines: [
          { account: debitAccountId, debit: pending.amount, credit: 0, memo: pending.narration || '' },
          { account: creditAccountId, debit: 0, credit: pending.amount, memo: pending.narration || '' }
        ],
        createdBy: waUser.erpUserId
      });
    });

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Journal entry posted.\n\nEntry #: ${entry.entryNumber}\nDebit: ${debitLabel} — ${fmt(pending.amount)}\nCredit: ${creditLabel} — ${fmt(pending.amount)}`
    );
  } catch (err) {
    console.error('[whatsapp] screenshot journal post failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Journal entry could not be posted. Please try again.');
  }
}

async function handleAiCommandFallback(waUser, rawText) {
  let aiResult = null;
  try {
    aiResult = await interpretNaturalLanguageCommand(rawText);
  } catch (err) {
    console.error('[whatsapp] AI fallback parse failed:', err);
    return false;
  }

  if (!aiResult?.commandText) return false;

  const parsedCommand = parseCommand(aiResult.commandText);
  if (!parsedCommand || parsedCommand.action === 'LOGOUT') return false;

  if (isReadOnlyAction(parsedCommand.action)) {
    await dispatchLine(waUser, parsedCommand, aiResult.commandText, { skipAiFallback: true });
    return true;
  }

  waUser.pendingAiCommand = {
    commandText: aiResult.commandText,
    summary: aiResult.summary || aiResult.commandText
  };
  waUser.markModified('pendingAiCommand');
  await waUser.save();

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `🤖 *Samjha gaya command:*\n${aiResult.summary}\n\n` +
      `Command: \`${aiResult.commandText}\`\n\n` +
      'Kya main yeh execute kar doon? Reply *YES* ya *NO*.'
  );
  return true;
}

async function handlePendingAiCommandConfirmation(waUser, text) {
  const answer = String(text || '').trim().toLowerCase();

  if (answer === 'yes' || answer === 'y') {
    const claimed = await WhatsAppUser.findOneAndUpdate(
      { _id: waUser._id, pendingAiCommand: { $ne: null } },
      { $set: { pendingAiCommand: null } },
      { new: false }
    );
    const pending = claimed?.pendingAiCommand;
    waUser.pendingAiCommand = null;

    if (!pending?.commandText) return;

    const parsedCommand = parseCommand(pending.commandText);
    if (!parsedCommand) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not execute interpreted command. Please try rephrasing.');
      return;
    }

    await dispatchLine(waUser, parsedCommand, pending.commandText, { skipAiFallback: true });
    return;
  }

  if (answer === 'no' || answer === 'n' || answer === 'cancel') {
    waUser.pendingAiCommand = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. Nothing was changed.');
    return;
  }

  await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to execute, or *NO* to cancel.');
}

async function handleReportPendingPurchaseOrders(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const rows = await computePendingPurchaseOrders({});
  if (!rows.length) {
    await sendWhatsAppMessage(waUser.phoneNumber, '✅ No pending purchase orders.');
    return;
  }

  const total = rows.reduce((s, r) => s + r.balanceDue, 0);
  const top = rows
    .slice(0, 5)
    .map((r) => `• ${r.poNumber} — ${r.supplier}: ${fmt(r.balanceDue)}`)
    .join('\n');

  const textBody =
    `📦 *Pending Purchase Orders*\n\n` +
    `Count: ${rows.length}\n` +
    `Total balance due: ${fmt(total)}\n\n${top}`;

  const spec = {
    title: 'Pending Purchase Orders',
    subtitle: `As of ${humanDate(new Date())}`,
    sections: [
      { lines: [`Count: ${rows.length}`, `Total balance due: ${fmt(total)}`] },
      { columns: ['PO #', 'Supplier', 'Date', 'Due Date', 'Status', 'Grand Total', 'Billed', 'Balance Due'], rows: rows.map((r) => [r.poNumber, r.supplier, humanDate(r.date), humanDate(r.dueDate), r.status, fmt(r.grandTotal), fmt(r.amountBilled), fmt(r.balanceDue)]) }
    ]
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesPL(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesProfitLoss({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Profit & Loss*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netSale || 0)}\n` +
    `COGS: ${fmt(s.cogs || 0)}\n` +
    `Gross Profit: *${fmt(s.grossProfit || 0)}* (${s.marginPct || 0}%)`;

  const spec = {
    title: 'Sales Profit & Loss',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netSale || 0)}`,
          `COGS: ${fmt(s.cogs || 0)}`,
          `Gross Profit: ${fmt(s.grossProfit || 0)} (${s.marginPct || 0}%)`
        ]
      },
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.netSale),
              fmt(p.cogs),
              fmt(p.grossProfit),
              `${p.marginPct}%`
            ])
          }
        : null,
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Net Sale', 'COGS', 'Gross Profit', 'Margin %'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.netSale),
              fmt(c.cogs),
              fmt(c.grossProfit),
              `${c.marginPct}%`
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportSalesSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computeSalesSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Sales Summary*\n${range}\n\n` +
    `Invoices: ${s.invoiceCount || 0}\n` +
    `Net Sales: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Sales Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Invoices: ${s.invoiceCount || 0}`,
          `Net Sales: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.customerRows?.length
        ? {
            heading: 'By Customer',
            columns: ['Customer', 'Invoices', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.customerRows.map((c) => [
              c.customerName || '',
              c.invoiceCount,
              fmt(c.grandTotal),
              fmt(c.amountPaid),
              fmt(c.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Price', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgPrice),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

async function handleReportPurchaseSummary(waUser, data) {
  if (!(await requireReportPermission(waUser))) return;

  const result = await computePurchaseSummary({ from: data.from, to: data.to });
  const s = result.summary || {};
  const range = periodLabel(data);

  const textBody =
    `📊 *Purchase Summary*\n${range}\n\n` +
    `Bills: ${s.billCount || 0}\n` +
    `Net Purchases: ${fmt(s.netAmount || 0)}\n` +
    `Tax: ${fmt(s.tax || 0)}\n` +
    `Grand Total: *${fmt(s.grandTotal || 0)}*\n` +
    `Paid: ${fmt(s.amountPaid || 0)} | Balance Due: ${fmt(s.balanceDue || 0)}`;

  const spec = {
    title: 'Purchase Summary',
    subtitle: range,
    sections: [
      {
        lines: [
          `Bills: ${s.billCount || 0}`,
          `Net Purchases: ${fmt(s.netAmount || 0)}`,
          `Tax: ${fmt(s.tax || 0)}`,
          `Grand Total: ${fmt(s.grandTotal || 0)}`,
          `Balance Due: ${fmt(s.balanceDue || 0)}`
        ]
      },
      result.supplierRows?.length
        ? {
            heading: 'By Supplier',
            columns: ['Supplier', 'Bills', 'Grand Total', 'Paid', 'Balance Due'],
            rows: result.supplierRows.map((sup) => [
              sup.supplierName || '',
              sup.billCount,
              fmt(sup.grandTotal),
              fmt(sup.amountPaid),
              fmt(sup.balanceDue)
            ])
          }
        : null,
      result.productRows?.length
        ? {
            heading: 'By Product',
            columns: ['SKU', 'Product', 'Qty', 'Avg Cost', 'Net Amount'],
            rows: result.productRows.map((p) => [
              p.sku || '',
              p.productName || '',
              p.quantity,
              fmt(p.avgCost),
              fmt(p.netAmount)
            ])
          }
        : null
    ].filter(Boolean)
  };

  await deliverReport(waUser, data.format, spec, textBody);
}

function buildScreenshotNarration(extracted, partyLabel, caption) {
  const parts = [];
  if (caption) parts.push(caption.trim());
  else if (extracted.purpose) parts.push(extracted.purpose);

  if (partyLabel) parts.push(partyLabel);
  else if (extracted.direction === 'OUT' && extracted.receiverTitle) parts.push(`To: ${extracted.receiverTitle}`);
  else if (extracted.direction === 'IN' && extracted.senderTitle) parts.push(`From: ${extracted.senderTitle}`);

  if (extracted.reference) parts.push(`Ref: ${extracted.reference}`);
  return parts.join(' | ') || 'WhatsApp bank payment screenshot';
}

async function handlePaymentScreenshot(waUser, mediaId, caption) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  const media = await downloadWhatsAppMedia(mediaId);
  if (!media.ok) {
    await sendWhatsAppMessage(waUser.phoneNumber, `❌ Could not download screenshot: ${media.error}`);
    return;
  }

  let extracted;
  try {
    extracted = await extractPaymentFromScreenshot(media.buffer, media.mimeType, caption);
  } catch (err) {
    console.error('[whatsapp] screenshot parse failed:', err);
    if (err.code === 'MISSING_API_KEY') {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '⚠️ Gemini API key is not set yet. Please add GEMINI_API_KEY in backend/.env to read screenshots.'
      );
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not read payment details from this screenshot. Please try a clearer image.');
    return;
  }

  if (!extracted.isPaymentScreenshot || !(extracted.amount > 0)) {
    await sendWhatsAppMessage(
      waUser.phoneNumber,
      '❌ No valid bank payment amount was found in this image. Please send a clear bank transfer screenshot.'
    );
    return;
  }

  const matched = await matchAccountsForScreenshot(extracted, caption);

  if (matched.allBankAccounts.length === 0) {
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ No active Bank/Cash accounts exist in the ERP yet. Please create one first.');
    return;
  }

  const pending = {
    step: null,
    amount: extracted.amount,
    date: extracted.date || new Date().toISOString().slice(0, 10),
    direction: matched.direction,
    reference: extracted.reference || '',
    narration: buildScreenshotNarration(
      { ...extracted, direction: matched.direction },
      matched.matchedPartyLabel,
      caption
    ),
    bankAccountId: matched.bankAccount ? String(matched.bankAccount._id) : null,
    bankGlAccountId: matched.bankAccount?.account ? String(matched.bankAccount.account._id) : null,
    bankLabel: matched.bankAccount
      ? `${matched.bankAccount.name}${matched.bankAccount.account?.code ? ` (${matched.bankAccount.account.code})` : ''}`
      : '',
    contraAccountId: matched.contraAccount ? String(matched.contraAccount._id) : null,
    contraLabel: matched.contraAccount ? `${matched.contraAccount.name} (${matched.contraAccount.code})` : '',
    partyLabel: matched.matchedPartyLabel || ''
  };

  await advanceScreenshotFlow(waUser, pending);
}

async function advanceScreenshotFlow(waUser, pending) {
  if (pending.direction !== 'IN' && pending.direction !== 'OUT') {
    pending.step = 'NEED_DIRECTION';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read*\nAmount: ${fmt(pending.amount)}\nDate: ${pending.date}${pending.reference ? `\nRef: ${pending.reference}` : ''}\n\n` +
        'Is this money *IN* (received) or *OUT* (paid)?\nReply *IN*, *OUT*, or *CANCEL*.'
    );
    return;
  }

  if (!pending.bankGlAccountId) {
    const bankAccounts = await BankAccount.find({ isActive: true }).populate('account').sort({ name: 1 });
    pending.step = 'NEED_BANK';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    const listText = bankAccounts
      .map((b, idx) => `${idx + 1}. ${b.name}${b.bankName ? ` (${b.bankName})` : ''}`)
      .join('\n');

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        `Bank account auto-detect nahi ho saka. Yeh kis bank account se hai?\n${listText}\n\n` +
        'Reply with the number or bank name (or *CANCEL*).'
    );
    return;
  }

  if (!pending.contraAccountId) {
    pending.step = 'NEED_CONTRA';
    waUser.pendingScreenshot = pending;
    waUser.markModified('pendingScreenshot');
    await waUser.save();

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `📄 *Screenshot Read* (${pending.direction === 'IN' ? 'Money IN' : 'Money OUT'})\n` +
        `Amount: ${fmt(pending.amount)} | Bank: ${pending.bankLabel}\n` +
        `Date: ${pending.date}${pending.reference ? ` | Ref: ${pending.reference}` : ''}\n\n` +
        'Yeh kis account se hogi? (Account name, code, customer, ya supplier ka naam likhein — ya *LIST* likhein accounts dekhne ke liye, ya *CANCEL*)'
    );
    return;
  }

  pending.step = 'CONFIRM';
  waUser.pendingScreenshot = pending;
  waUser.markModified('pendingScreenshot');
  await waUser.save();

  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `📝 *Confirm Journal Entry*\n\n` +
      `Debit: ${debitLabel} — ${fmt(pending.amount)}\n` +
      `Credit: ${creditLabel} — ${fmt(pending.amount)}\n` +
      `Date: ${pending.date}\n` +
      `${pending.reference ? `Ref: ${pending.reference}\n` : ''}` +
      `Narration: ${pending.narration}\n\n` +
      'Reply *YES* to post or *NO* to cancel.'
  );
}

async function handlePendingScreenshotReply(waUser, text) {
  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();
  const pending = { ...waUser.pendingScreenshot };

  if (lower === 'cancel' || (pending.step !== 'CONFIRM' && lower === 'no')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
    return;
  }

  if (pending.step === 'NEED_DIRECTION') {
    if (lower === 'in' || lower === 'received' || lower === 'deposit') {
      pending.direction = 'IN';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    if (lower === 'out' || lower === 'paid' || lower === 'sent' || lower === 'payment') {
      pending.direction = 'OUT';
      await advanceScreenshotFlow(waUser, pending);
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *IN*, *OUT*, or *CANCEL*.');
    return;
  }

  if (pending.step === 'NEED_BANK') {
    const bankAcc = await resolveBankAccountReply(trimmed);
    if (!bankAcc || !bankAcc.account) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Bank account not matched. Please reply with the number or exact name (or *CANCEL*).');
      return;
    }
    pending.bankAccountId = String(bankAcc._id);
    pending.bankGlAccountId = String(bankAcc.account._id);
    pending.bankLabel = `${bankAcc.name}${bankAcc.account.code ? ` (${bankAcc.account.code})` : ''}`;
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'NEED_CONTRA') {
    if (lower === 'list') {
      const accounts = await Account.find({ isActive: true }).sort({ code: 1 }).limit(30).lean();
      const lines = accounts.map((a) => `• ${a.code} — ${a.name}`).join('\n');
      await sendWhatsAppMessage(waUser.phoneNumber, `📋 *Accounts:*\n${lines}\n\nReply with account code or name (or *CANCEL*).`);
      return;
    }

    const resolved = await resolveContraAccountReply(trimmed, pending.direction);
    if (!resolved) {
      await sendWhatsAppMessage(
        waUser.phoneNumber,
        '❌ Account not found or ambiguous. Reply with exact account code/name, *LIST*, or *CANCEL*.'
      );
      return;
    }

    if (String(resolved.account._id) === String(pending.bankGlAccountId)) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Contra account cannot be the same as the bank account.');
      return;
    }

    pending.contraAccountId = String(resolved.account._id);
    pending.contraLabel = `${resolved.account.name} (${resolved.account.code})`;
    if (resolved.partyLabel) {
      pending.narration = `${resolved.partyLabel} | ${pending.narration}`;
    }
    await advanceScreenshotFlow(waUser, pending);
    return;
  }

  if (pending.step === 'CONFIRM') {
    if (lower === 'yes' || lower === 'y') {
      await postScreenshotJournal(waUser, pending);
      return;
    }
    if (lower === 'no' || lower === 'n') {
      waUser.pendingScreenshot = null;
      await waUser.save();
      await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. No journal entry was posted.');
      return;
    }
    await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to post the journal entry, or *NO* to cancel.');
  }
}

async function postScreenshotJournal(waUser, pending) {
  const permissions = await getPermissions(waUser);
  if (!hasPermission(permissions, 'accounting.manage')) {
    waUser.pendingScreenshot = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, "❌ You don't have permission to post journal entries.");
    return;
  }

  // Atomically claim & clear pendingScreenshot so a rapid double "YES" cannot post twice.
  const claimed = await WhatsAppUser.findOneAndUpdate(
    { _id: waUser._id, 'pendingScreenshot.step': 'CONFIRM' },
    { $set: { pendingScreenshot: null } },
    { new: false }
  );
  if (!claimed) {
    return;
  }
  waUser.pendingScreenshot = null;

  const debitAccountId = pending.direction === 'IN' ? pending.bankGlAccountId : pending.contraAccountId;
  const creditAccountId = pending.direction === 'IN' ? pending.contraAccountId : pending.bankGlAccountId;
  const debitLabel = pending.direction === 'IN' ? pending.bankLabel : pending.contraLabel;
  const creditLabel = pending.direction === 'IN' ? pending.contraLabel : pending.bankLabel;

  try {
    const entry = await withTransaction(async () => {
      return postJournal({
        date: pending.date ? new Date(pending.date) : new Date(),
        sourceType: 'MANUAL',
        reference: pending.reference || '',
        narration: pending.narration || 'WhatsApp bank payment screenshot',
        lines: [
          { account: debitAccountId, debit: pending.amount, credit: 0, memo: pending.narration || '' },
          { account: creditAccountId, debit: 0, credit: pending.amount, memo: pending.narration || '' }
        ],
        createdBy: waUser.erpUserId
      });
    });

    await sendWhatsAppMessage(
      waUser.phoneNumber,
      `✅ Journal entry posted.\n\nEntry #: ${entry.entryNumber}\nDebit: ${debitLabel} — ${fmt(pending.amount)}\nCredit: ${creditLabel} — ${fmt(pending.amount)}`
    );
  } catch (err) {
    console.error('[whatsapp] screenshot journal post failed:', err);
    await sendWhatsAppMessage(waUser.phoneNumber, '❌ Journal entry could not be posted. Please try again.');
  }
}

async function handleAiCommandFallback(waUser, rawText) {
  let aiResult = null;
  try {
    aiResult = await interpretNaturalLanguageCommand(rawText);
  } catch (err) {
    console.error('[whatsapp] AI fallback parse failed:', err);
    return false;
  }

  if (!aiResult?.commandText) return false;

  const parsedCommand = parseCommand(aiResult.commandText);
  if (!parsedCommand || parsedCommand.action === 'LOGOUT') return false;

  if (isReadOnlyAction(parsedCommand.action)) {
    await dispatchLine(waUser, parsedCommand, aiResult.commandText, { skipAiFallback: true });
    return true;
  }

  waUser.pendingAiCommand = {
    commandText: aiResult.commandText,
    summary: aiResult.summary || aiResult.commandText
  };
  waUser.markModified('pendingAiCommand');
  await waUser.save();

  await sendWhatsAppMessage(
    waUser.phoneNumber,
    `🤖 *Samjha gaya command:*\n${aiResult.summary}\n\n` +
      `Command: \`${aiResult.commandText}\`\n\n` +
      'Kya main yeh execute kar doon? Reply *YES* ya *NO*.'
  );
  return true;
}

async function handlePendingAiCommandConfirmation(waUser, text) {
  const answer = String(text || '').trim().toLowerCase();

  if (answer === 'yes' || answer === 'y') {
    const claimed = await WhatsAppUser.findOneAndUpdate(
      { _id: waUser._id, pendingAiCommand: { $ne: null } },
      { $set: { pendingAiCommand: null } },
      { new: false }
    );
    const pending = claimed?.pendingAiCommand;
    waUser.pendingAiCommand = null;

    if (!pending?.commandText) return;

    const parsedCommand = parseCommand(pending.commandText);
    if (!parsedCommand) {
      await sendWhatsAppMessage(waUser.phoneNumber, '❌ Could not execute interpreted command. Please try rephrasing.');
      return;
    }

    await dispatchLine(waUser, parsedCommand, pending.commandText, { skipAiFallback: true });
    return;
  }

  if (answer === 'no' || answer === 'n' || answer === 'cancel') {
    waUser.pendingAiCommand = null;
    await waUser.save();
    await sendWhatsAppMessage(waUser.phoneNumber, 'Cancelled. Nothing was changed.');
    return;
  }

  await sendWhatsAppMessage(waUser.phoneNumber, 'Please reply *YES* to execute, or *NO* to cancel.');
}
