/**
 * Restricted character repertoires. Every other charset is limited only by what its coded
 * character set can carry.
 *
 * SPEC-Q-116: the UN/EDIFACT level A and B sets follow ISO 9735 as published by UNECE, and the
 * X12 basic and extended sets follow the X12 character set rules; the spec owner confirms both.
 */

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';

/** UN/EDIFACT level A specials: space . , - ( ) / = ' + : ? ! " % & * ; < > */
const EDIFACT_SPECIALS = ` .,-()/='+:?!"%&*;<>`;

/** X12 basic specials: space ! " & ' ( ) * + , - . / : ; ? = */
const X12_BASIC_SPECIALS = ` !"&'()*+,-./:;?=`;
/** X12 extended adds lower case letters and % @ [ ] _ { } \ | < > ~ ^ # $ ` */
const X12_EXTENDED_SPECIALS = '%@[]_{}\\|<>~^#$`';

function set(...parts: string[]): ReadonlySet<string> {
  return new Set([...parts.join('')]);
}

export const UNOA_REPERTOIRE = set(UPPER, DIGITS, EDIFACT_SPECIALS);
export const UNOB_REPERTOIRE = set(UPPER, LOWER, DIGITS, EDIFACT_SPECIALS);
export const X12_BASIC_REPERTOIRE = set(UPPER, DIGITS, X12_BASIC_SPECIALS);
export const X12_EXTENDED_REPERTOIRE = set(
  UPPER,
  LOWER,
  DIGITS,
  X12_BASIC_SPECIALS,
  X12_EXTENDED_SPECIALS,
);
