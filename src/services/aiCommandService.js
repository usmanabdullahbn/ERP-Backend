const Account = require('../models/Account');
const BankAccount = require('../models/BankAccount');

const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

const TRIVIAL_MESSAGES = new Set([
  'hi', 'hello', 'hey', 'salam', 'assalam', 'assalamualaikum', 'aoa', 'ws',
  'ok', 'okay', 'k', 'kk', 'thanks', 'thank you', 'shukriya', 'thx',
  'yes', 'no', 'y', 'n', 'han', 'haan', 'nahi', 'ji', 'jee', 'good', 'nice', 'done'
]);

const READ_ONLY_ACTIONS = new Set([
  'HELP',
  'REPORT_BALANCE',
  'REPORT_LEDGER',
  'REPORT_PL',
  'REPORT_SALES_PL',
  'REPORT_SALES_SUMMARY',
  'REPORT_PURCHASE_SUMMARY',
  'REPORT_INVOICE_REGISTER',
  'REPORT_BILL_REGISTER',
  'REPORT_BALANCE_SHEET',
  'REPORT_TRIAL_BALANCE',
  'REPORT_STOCK',
  'REPORT_AGED_RECEIVABLES',
  'REPORT_AGED_PAYABLES',
  'REPORT_PENDING_ORDERS',
  'REPORT_PENDING_PURCHASE_ORDERS'
]);

function isSkippableForAi(rawText) {
  const cleaned = String(rawText || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .trim();
  if (!cleaned || cleaned.length < 4) return true;
  if (TRIVIAL_MESSAGES.has(cleaned)) return true;
  return false;
}

function isReadOnlyAction(action) {
  return READ_ONLY_ACTIONS.has(action);
}

/*
  Translates a natural-language WhatsApp message (English or Roman Urdu) into
  one of the ERP's canonical command strings so whatsappParser + dispatchLine
  can validate and execute it safely.
*/
async function interpretNaturalLanguageCommand(rawText) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  if (isSkippableForAi(rawText)) return null;

  const [accounts, bankAccounts] = await Promise.all([
    Account.find({ isActive: true }).select('code name type').sort({ code: 1 }).limit(60).lean(),
    BankAccount.find({ isActive: true }).select('name bankName').sort({ name: 1 }).limit(20).lean()
  ]);

  const accountList = accounts.map((a) => `${a.code}:${a.name}(${a.type})`).join(', ');
  const bankList = bankAccounts.map((b) => b.name).join(', ');

  const prompt = [
    'You are an ERP WhatsApp command translator. The user may write in English, Roman Urdu, or Urdu-English mix.',
    'Convert their message into ONE exact canonical ERP command from the list below, or return understood=false if it is not an ERP request or is missing critical info (like amount/name).',
    'IMPORTANT GUARDRAIL: Deleting, removing, or voiding any record via WhatsApp is strictly forbidden for all users. Never output a delete command; if the user asks to delete anything, return understood=false.',
    '',
    'Supported canonical command formats:',
    '- create customer <name> [phone <number>]',
    '- create supplier <name> [phone <number>]',
    '- create product <name> @ <price>',
    '- create order for <customer>: <qty> x <product> @ <price>',
    '- create invoice for <customer>: <qty> x <product> @ <price> [draft]',
    '- create purchase order from <supplier>: <qty> x <product> @ <price>',
    '- create bill from <supplier>: <qty> x <product> @ <price> [draft]',
    '- journal debit <accountCodeOrName> credit <accountCodeOrName> <amount> [narration]',
    '- receive <amount> from <customer> into <bankAccountName> [via cash|bank_transfer|cheque|online]',
    '- pay <amount> to <supplier> from <bankAccountName> [via cash|bank_transfer|cheque|online]',
    '- deposit <amount> into <bankAccountName> from <accountCodeOrName> [note]',
    '- withdraw <amount> from <bankAccountName> for <accountCodeOrName> [note]',
    '- transfer <amount> from <bankAccountName> to <bankAccountName>',
    '- increase stock <product> by <qty> in <warehouse>, <reason>',
    '- decrease stock <product> by <qty> in <warehouse>, <reason>',
    '- report p&l [pdf|excel]',
    '- report sales p&l [pdf|excel]',
    '- report sales summary [pdf|excel]',
    '- report purchase summary [pdf|excel]',
    '- report invoice register [pdf|excel]',
    '- report bill register [pdf|excel]',
    '- report balance sheet [pdf|excel]',
    '- report trial balance [pdf|excel]',
    '- report stock [pdf|excel]',
    '- report aged receivables [pdf|excel]',
    '- report aged payables [pdf|excel]',
    '- <customerOrSupplierNameOrCode> balance',
    '- <customerOrSupplierNameOrCode> ledger [pdf|excel]',
    '',
    accountList ? `Available GL Accounts: ${accountList}` : '',
    bankList ? `Available Bank/Cash Accounts: ${bankList}` : '',
    '',
    `User message: "${String(rawText).trim()}"`,
    '',
    'Return ONLY valid JSON:',
    '{ "understood": boolean, "commandText": string, "summary": string }'
  ]
    .filter(Boolean)
    .join('\n');

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    DEFAULT_GEMINI_MODEL
  )}:generateContent`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json'
      }
    })
  });

  if (!response.ok) return null;

  const data = await response.json();
  const rawReply = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  if (!rawReply) return null;

  const cleaned = rawReply.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  const parsed = JSON.parse(cleaned);
  if (!parsed?.understood || !parsed?.commandText) return null;

  return {
    commandText: String(parsed.commandText).trim(),
    summary: String(parsed.summary || parsed.commandText).trim()
  };
}

module.exports = {
  interpretNaturalLanguageCommand,
  isReadOnlyAction
};
