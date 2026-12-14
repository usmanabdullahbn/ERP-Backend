const Account = require('../models/Account');
const BankAccount = require('../models/BankAccount');
const Customer = require('../models/Customer');
const Supplier = require('../models/Supplier');
const SYS = require('../utils/systemAccounts');

const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

function normalizeDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/*
  Uses Gemini Vision REST API (free tier supported via Google AI Studio key)
  to extract structured payment details from a bank/wallet transfer screenshot.
*/
async function extractPaymentFromScreenshot(buffer, mimeType, caption = '') {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is not configured in backend/.env.');
    err.code = 'MISSING_API_KEY';
    throw err;
  }

  const prompt = [
    'You are an accounting assistant reading a Pakistani or international bank/mobile-wallet payment screenshot (e.g. Meezan, HBL, UBL, Alfalah, MCB, Allied, SadaPay, NayaPay, JazzCash, EasyPaisa, Raast, IBFT).',
    caption ? `The user also wrote this caption with the screenshot: "${caption}"` : '',
    'Extract the payment details and return ONLY valid JSON with these exact keys:',
    '{',
    '  "isPaymentScreenshot": boolean,',
    '  "amount": number or null,',
    '  "date": "YYYY-MM-DD" or null,',
    '  "direction": "OUT" | "IN" | "UNKNOWN",',
    '  "reference": string or "",',
    '  "senderBank": string or "",',
    '  "senderAccount": string or "",',
    '  "senderTitle": string or "",',
    '  "receiverBank": string or "",',
    '  "receiverAccount": string or "",',
    '  "receiverTitle": string or "",',
    '  "purpose": string or ""',
    '}',
    'Rules:',
    '- amount must be a plain positive number in PKR/currency (no commas or "Rs").',
    '- direction is "OUT" if the screenshot shows money sent/paid/transferred out, "IN" if money was received/credited, otherwise "UNKNOWN".',
    '- reference should be the TID / Reference # / IBFT # / RRN if visible.',
    '- purpose should capture any remarks/comments/category visible on the receipt or in the user caption.'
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
      contents: [
        {
          parts: [
            { text: prompt },
            {
              inline_data: {
                mime_type: mimeType || 'image/jpeg',
                data: buffer.toString('base64')
              }
            }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json'
      }
    })
  });

  const data = await response.json();
  if (!response.ok) {
    const msg = data?.error?.message || `Gemini API error (${response.status})`;
    const err = new Error(msg);
    err.code = 'GEMINI_API_ERROR';
    throw err;
  }

  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  if (!rawText) {
    throw new Error('Empty response from Gemini Vision.');
  }

  const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  const parsed = JSON.parse(cleaned);

  const rawDate = parsed.date && /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.date)) ? String(parsed.date) : null;
  const validDate = rawDate && !Number.isNaN(Date.parse(rawDate)) ? rawDate : null;

  return {
    isPaymentScreenshot: Boolean(parsed.isPaymentScreenshot),
    amount: Number(parsed.amount) > 0 ? Math.round(Number(parsed.amount) * 100) / 100 : null,
    date: validDate,
    direction: ['OUT', 'IN'].includes(parsed.direction) ? parsed.direction : 'UNKNOWN',
    reference: String(parsed.reference || '').trim(),
    senderBank: String(parsed.senderBank || '').trim(),
    senderAccount: String(parsed.senderAccount || '').trim(),
    senderTitle: String(parsed.senderTitle || '').trim(),
    receiverBank: String(parsed.receiverBank || '').trim(),
    receiverAccount: String(parsed.receiverAccount || '').trim(),
    receiverTitle: String(parsed.receiverTitle || '').trim(),
    purpose: String(parsed.purpose || '').trim()
  };
}

function scoreBankAccount(bankAcc, extracted, caption) {
  const accDigits = normalizeDigits(bankAcc.accountNumber);
  const last4 = accDigits.length >= 4 ? accDigits.slice(-4) : accDigits;

  const senderDigits = normalizeDigits(extracted.senderAccount);
  const receiverDigits = normalizeDigits(extracted.receiverAccount);

  let score = 0;
  let inferredDirection = null;

  if (last4 && senderDigits && senderDigits.endsWith(last4)) {
    score += 100;
    inferredDirection = 'OUT';
  }
  if (last4 && receiverDigits && receiverDigits.endsWith(last4)) {
    score += 100;
    inferredDirection = 'IN';
  }

  const bankTokens = normalizeText(`${bankAcc.bankName} ${bankAcc.name}`)
    .split(' ')
    .filter((t) => t.length >= 3 && t !== 'bank' && t !== 'account' && t !== 'current' && t !== 'saving');

  const senderText = normalizeText(`${extracted.senderBank} ${extracted.senderTitle}`);
  const receiverText = normalizeText(`${extracted.receiverBank} ${extracted.receiverTitle}`);
  const captionText = normalizeText(caption);

  for (const token of bankTokens) {
    if (senderText.includes(token)) {
      score += 20;
      if (!inferredDirection) inferredDirection = 'OUT';
    }
    if (receiverText.includes(token)) {
      score += 20;
      if (!inferredDirection) inferredDirection = 'IN';
    }
    if (captionText.includes(token)) {
      score += 15;
    }
  }

  return { score, inferredDirection };
}

function matchBestByName(records, searchTexts, nameField = 'name') {
  const candidates = [];
  for (const text of searchTexts) {
    const norm = normalizeText(text);
    if (!norm || norm.length < 3) continue;

    for (const rec of records) {
      const recName = normalizeText(rec[nameField]);
      const recCode = normalizeText(rec.code);
      if (!recName) continue;

      if (recCode && norm === recCode) {
        candidates.push({ rec, score: 100 });
      } else if (norm === recName) {
        candidates.push({ rec, score: 90 });
      } else if (norm.includes(recName) || recName.includes(norm)) {
        candidates.push({ rec, score: 60 });
      } else {
        const tokens = recName.split(' ').filter((t) => t.length >= 3);
        const matchedTokens = tokens.filter((t) => norm.includes(t));
        if (matchedTokens.length > 0 && matchedTokens.length >= Math.ceil(tokens.length / 2)) {
          candidates.push({ rec, score: 30 + matchedTokens.length * 10 });
        }
      }
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score);
  if (candidates.length > 1 && candidates[0].score === candidates[1].score && !candidates[0].rec._id.equals(candidates[1].rec._id)) {
    return null; // ambiguous
  }
  return candidates[0].rec;
}

/*
  Attempts to automatically resolve both sides of the journal entry:
  1. bankAccount -> our BankAccount (and its linked GL Account)
  2. contraAccount -> the other GL Account (Expense, Income, AR for Customer, AP for Supplier)
*/
async function matchAccountsForScreenshot(extracted, caption = '') {
  const [bankAccounts, accounts, customers, suppliers] = await Promise.all([
    BankAccount.find({ isActive: true }).populate('account').sort({ name: 1 }),
    Account.find({ isActive: true }).sort({ code: 1 }),
    Customer.find({ isActive: true }).select('code name').lean(),
    Supplier.find({ isActive: true }).select('code name').lean()
  ]);

  let matchedBankAccount = null;
  let direction = extracted.direction;

  if (bankAccounts.length === 1) {
    matchedBankAccount = bankAccounts[0];
    const scored = scoreBankAccount(bankAccounts[0], extracted, caption);
    if (direction === 'UNKNOWN' && scored.inferredDirection) {
      direction = scored.inferredDirection;
    }
  } else if (bankAccounts.length > 1) {
    const scored = bankAccounts
      .map((ba) => ({ ba, ...scoreBankAccount(ba, extracted, caption) }))
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score);

    if (scored.length === 1 || (scored.length > 1 && scored[0].score > scored[1].score)) {
      matchedBankAccount = scored[0].ba;
      if (direction === 'UNKNOWN' && scored[0].inferredDirection) {
        direction = scored[0].inferredDirection;
      }
    }
  }

  // Build search hints for the counterparty / contra account
  const counterpartyTitle =
    direction === 'OUT'
      ? extracted.receiverTitle
      : direction === 'IN'
        ? extracted.senderTitle
        : `${extracted.receiverTitle} ${extracted.senderTitle}`.trim();

  const searchHints = [caption, extracted.purpose, counterpartyTitle].filter(Boolean);

  // Exclude bank GL accounts from contra matching so we don't match the same bank account
  const bankGlIds = new Set(bankAccounts.map((b) => String(b.account?._id || b.account)));
  const nonBankAccounts = accounts.filter((a) => !bankGlIds.has(String(a._id)));

  let matchedContraAccount = matchBestByName(nonBankAccounts, searchHints);
  let matchedPartyLabel = '';

  if (!matchedContraAccount) {
    if (direction === 'IN' || direction === 'UNKNOWN') {
      const customer = matchBestByName(customers, searchHints);
      if (customer) {
        matchedContraAccount = accounts.find((a) => a.code === SYS.ACCOUNTS_RECEIVABLE) || null;
        matchedPartyLabel = `Customer: ${customer.name} (${customer.code})`;
        if (direction === 'UNKNOWN') direction = 'IN';
      }
    }
    if (!matchedContraAccount && (direction === 'OUT' || direction === 'UNKNOWN')) {
      const supplier = matchBestByName(suppliers, searchHints);
      if (supplier) {
        matchedContraAccount = accounts.find((a) => a.code === SYS.ACCOUNTS_PAYABLE) || null;
        matchedPartyLabel = `Supplier: ${supplier.name} (${supplier.code})`;
        if (direction === 'UNKNOWN') direction = 'OUT';
      }
    }
  }

  if (direction === 'UNKNOWN' && matchedContraAccount) {
    if (matchedContraAccount.type === 'EXPENSE' || matchedContraAccount.type === 'LIABILITY') {
      direction = 'OUT';
    } else if (matchedContraAccount.type === 'INCOME') {
      direction = 'IN';
    }
  }

  return {
    direction,
    bankAccount: matchedBankAccount,
    contraAccount: matchedContraAccount,
    matchedPartyLabel,
    allBankAccounts: bankAccounts
  };
}

/*
  Resolves a user-typed bank account reply (number from list, name, or bank name).
*/
async function resolveBankAccountReply(replyText) {
  const bankAccounts = await BankAccount.find({ isActive: true }).populate('account').sort({ name: 1 });
  const trimmed = String(replyText || '').trim();
  const num = Number(trimmed);
  if (Number.isInteger(num) && num >= 1 && num <= bankAccounts.length) {
    return bankAccounts[num - 1];
  }
  const regex = new RegExp(escapeRegex(trimmed), 'i');
  const matches = bankAccounts.filter((b) => regex.test(b.name) || regex.test(b.bankName));
  return matches.length === 1 ? matches[0] : null;
}

/*
  Resolves a user-typed contra account reply (GL code, account name, customer, or supplier).
*/
async function resolveContraAccountReply(replyText, direction) {
  const trimmed = String(replyText || '').trim();
  if (!trimmed) return null;

  const exactCode = await Account.findOne({ code: trimmed, isActive: true });
  if (exactCode) return { account: exactCode, partyLabel: '' };

  const regex = new RegExp(escapeRegex(trimmed), 'i');
  const accMatches = await Account.find({ isActive: true, name: regex }).limit(5);
  if (accMatches.length === 1) {
    return { account: accMatches[0], partyLabel: '' };
  }

  if (direction === 'IN' || direction === 'UNKNOWN') {
    const cust = await Customer.find({ isActive: true, $or: [{ name: regex }, { code: regex }] }).limit(2);
    if (cust.length === 1) {
      const ar = await Account.findOne({ code: SYS.ACCOUNTS_RECEIVABLE, isActive: true });
      if (ar) return { account: ar, partyLabel: `Customer: ${cust[0].name} (${cust[0].code})`, inferredDirection: 'IN' };
    }
  }

  if (direction === 'OUT' || direction === 'UNKNOWN') {
    const supp = await Supplier.find({ isActive: true, $or: [{ name: regex }, { code: regex }] }).limit(2);
    if (supp.length === 1) {
      const ap = await Account.findOne({ code: SYS.ACCOUNTS_PAYABLE, isActive: true });
      if (ap) return { account: ap, partyLabel: `Supplier: ${supp[0].name} (${supp[0].code})`, inferredDirection: 'OUT' };
    }
  }

  return null;
}

module.exports = {
  extractPaymentFromScreenshot,
  matchAccountsForScreenshot,
  resolveBankAccountReply,
  resolveContraAccountReply
};
