import type { Redactor } from "@anton/agent-runtime";

// A password or key written as a sentence ("my password is hunter2") has no recognizable shape, so
// the redactor's patterns cannot see it. This adds a cue plus a value, English, German, Russian
// and Ukrainian, with explicit word boundaries (so "spin-off", "bypass" and "pass-through" do not
// match), and a few shapes the redactor lacks (card numbers, IBANs). Best effort: a second filter
// next to the `credentials` topic the model must declare, not a classifier.
const START = "(?<![\\p{L}\\p{N}])";
const CUES = [
  "pass(?:word|wort|wd|code|phrase)?",
  "pw",
  "pwd",
  "pin",
  "secret",
  "token",
  "api[\\s_-]?key",
  "private[\\s_-]?key",
  "kennwort",
  "парол[ьяі]",
  "ключ",
  "токен",
].join("|");
const LINK =
  "(?:\\s+(?:is|ist|set\\s+to|to|=|:|\u0435\u0441\u0442\u044c|\u0454)|\\s*[:=]|\\s+[\u2014\u2013-])";
const OWNER = "\\s+(?:\u043e\u0442|\u0434\u043e|\u0434\u043b\u044f|for|von|f\u00fcr)\\s+\\S+";
// "password for the bank 12345": an owner phrase and then a value that holds a digit; or a link word and a value.
const CREDENTIAL_CUE = new RegExp(
  `${START}(?:${CUES})(?![\\p{L}\\p{N}])(?:(?:${OWNER})?${LINK}\\s*\\S{3,}|${OWNER}\\s+\\S*\\d\\S*)`,
  "iu",
);
const PEM_HEADER = /-----BEGIN [A-Z ]{0,20}PRIVATE KEY-----/;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i;
const IBAN =
  /(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,4})?(?![A-Za-z0-9])/;
const CARD_RUN = /(?<![\d])\d(?:[ -]?\d){12,18}(?![\d])/g;

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let value = Number(digits.charAt(index));
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

function hasCardNumber(text: string): boolean {
  for (const match of text.matchAll(CARD_RUN)) {
    const digits = match[0].replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) return true;
  }
  return false;
}

/**
 * True for text that looks like a key, token, password, card number, IBAN or private key. Built
 * from the same redactor the model requests go through (so the gateway key and
 * `ANTON_REDACTION_LITERALS` count). Never logs or returns what matched.
 */
export function createSecretGuard(redactor: Redactor): (text: string) => boolean {
  return (text) =>
    redactor(text) !== text ||
    CREDENTIAL_CUE.test(text) ||
    PEM_HEADER.test(text) ||
    BEARER.test(text) ||
    IBAN.test(text) ||
    hasCardNumber(text);
}
