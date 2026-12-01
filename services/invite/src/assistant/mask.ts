// What is removed from text and names before the model sees them (spec §3.4). One function for message text, display
// names, place names and titles alike.

// Text is folded to NFKC and stripped of invisible characters first, so fullwidth letters, zero-width spaces and the
// like cannot hide an address from the patterns below.
const INVISIBLE = /(?![\t\n\r])[\p{Default_Ignorable_Code_Point}\p{Cc}]/gu;

// Hosts and email local parts may be internationalized. Japanese puts no spaces between words, so where an address
// starts or ends a run of Japanese script and a run of any other letters are told apart: an address written against
// a Japanese word leaves the word alone. Combining marks join either run. `。` (what NFKC leaves of `｡`) also
// separates an email host's labels, but only before an ASCII TLD.
const JA = String.raw`[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}]`;
const LETTERS = [String.raw`[\p{L}--${JA}]`, String.raw`[\p{L}&&${JA}]`];
const ALNUMS = [String.raw`[[\p{L}\p{N}]--${JA}]`, String.raw`[[\p{L}\p{N}]&&${JA}]`];
const either = (f: (set: string) => string, sets: string[]) => `(?:${sets.map(f).join('|')})`;
const run = (extra: string) => (set: string) => String.raw`(?<![${set}\p{M}${extra}])[${set}\p{M}${extra}]+`;
const LABEL = String.raw`[\p{L}\p{M}\p{N}\-]+`;
const TLD = either((set) => String.raw`[${set}\p{M}]{2,}`, LETTERS);
const RUN = either(run(String.raw`\-`), ALNUMS);
const LOCAL = either(run(String.raw`_.%+\-`), ALNUMS);
const MAIL_HOST = String.raw`(?:${LABEL}[.。])*${LABEL}(?:\.${TLD}|[.。][a-z]{2,})`;
// Japanese prose is one long run of labels, so a bare link's later labels are matched atomically (lookahead plus
// backreference), and never from just after `label.`, where the earlier label's start already tried.
const BARE_HOST = String.raw`(?<![\p{L}\p{M}\p{N}\-]\.)${RUN}\.(?=((?:${LABEL}\.)*))\1${TLD}`;

const FENCE = /```[\s\S]*?(?:```|$)/g;
const URL = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:|matrix:)[^\s<>"'）」]+/gi;
const BARE_URL = new RegExp(String.raw`${BARE_HOST}\/[^\s<>"'）」]*`, 'giv');
const MATRIX_ID = /[@!#$][\w.=/+-]+:(?:(?:[a-z0-9-]+\.)+[a-z0-9-]+|localhost)(?::\d+)?/gi;
const OPAQUE_ID = /[!$][\w+/=-]{16,}/g;
const EMAIL = new RegExp(`${LOCAL}@${MAIL_HOST}`, 'giv');

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A link's trailing punctuation belongs to the sentence.
const link = (m: string) => `[link]${/[.,;:!?)\]]+$/.exec(m)?.[0] ?? ''}`;

export function masker(serverName: string) {
  const server = new RegExp(escape(serverName), 'gi');
  return (text: string): string =>
    text
      .normalize('NFKC')
      .replace(INVISIBLE, '')
      .replace(FENCE, '[code]')
      .replace(URL, link)
      .replace(BARE_URL, link)
      .replace(MATRIX_ID, '')
      .replace(OPAQUE_ID, '')
      .replace(EMAIL, '[email]')
      .replace(server, '')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .trim();
}

export type Mask = ReturnType<typeof masker>;
