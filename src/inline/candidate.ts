import { sensitive } from './policy';

export function fragment(text: string): string | undefined {
  // Only time a complete first line, or a syntactically closed short expression.
  const end = text.indexOf('\n', text.search(/\S/));
  if (end >= 0) return text.slice(0, end).trimEnd();
  if (text.trim().length >= 4 && /[;)\]}]\s*$/.test(text)) return text;
}

const prose =
  /^(?:```|~~~|#{1,3}\s*(?:explanation|solution|说明|解释)\b|(?:sure|certainly|here(?:'s| is| are)|the (?:code|answer|function)|this (?:code|function|will)|you (?:can|should)|as an ai)\b|(?:以下是|这里是|好的[，,]|这段代码|当然可以|请注意|解释[：:]))/i;
const markers =
  /<\||\|>|<\[fim-|<\/?(?:fim_\w+|filename)>|(?:^|\n)\s*(?:```|~~~)|[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]|[\uD800-\uDFFF]/u;

export function clean(raw: string, before: string, after: string): string | undefined {
  if (/<\/?(?:think|thinking|reasoning|analysis|tool_call)\b/i.test(raw)) return;
  if (raw.length > 4096 || !raw.trim() || sensitive(raw) || markers.test(raw)) return;
  let s = raw.replace(/\r\n?/g, '\n').trimEnd();
  const left = before.slice(before.lastIndexOf('\n') + 1).slice(-1024);
  const right = after.slice(0, 4096).replace(/\r\n?/g, '\n');
  if (!/['"`][^'"`]*$/.test(left) && prose.test(s.trimStart())) return;

  // A FIM model may echo the line, the receiver, or just the partially typed identifier.
  const prefix = left.trimStart();
  if (prefix.length >= 3 && s.trimStart().startsWith(prefix)) s = s.trimStart().slice(prefix.length);
  else {
    const receiver = left.match(/[\p{L}\p{N}_$]+(?:\??\.[\p{L}\p{N}_$]*)*$/u)?.[0];
    if (receiver && receiver.length >= 2 && s.startsWith(receiver)) s = s.slice(receiver.length);
    else {
      const word = receiver?.split('.').pop();
      if (word && word.length >= 2 && s.startsWith(word)) s = s.slice(word.length);
    }
  }
  if (!prefix && left && s.startsWith(left)) s = s.slice(left.length);
  if (left.endsWith(' ') && s.startsWith(' ') && prefix && !/['"`]/.test(left)) s = s.trimStart();

  // Keep existing suffix in the editor. Drop any following, already-present lines.
  const next = right.indexOf('\n');
  if (next >= 0) {
    const line = right.slice(next).match(/^\n+[^\n]+/)?.[0];
    if (line?.trim() && s.includes(line)) s = s.slice(0, s.indexOf(line));
  }
  for (let n = Math.min(right.length, s.length); n > 0; --n) {
    if (s.endsWith(right.slice(0, n))) {
      // Preserve inner closes, e.g. f(|) followed by g() still needs both ')'.
      const close = right[0],
        open = ({ ')': '(', ']': '[', '}': '{' } as Record<string, string>)[close];
      if (n === 1 && open && s.split(open).length >= s.split(close).length) break;
      if (n === 1 && /\w/.test(right[0]) && right.length > 1 && /\w/.test(right[1])) break;
      s = s.slice(0, -n);
      break;
    }
  }
  s = s.trimEnd();
  if (!s.trim() || s === prefix || right.startsWith(s) || (prose.test(s.trimStart()) && !/['"`]/.test(left)))
    return;
  if (s.split('\n').length > 60 || (/^(?:[\])};,]|["'`])$/.test(s) && right.trimStart().startsWith(s)))
    return;
  if (
    /^[\p{L}_$][\p{L}\d_$]+/u.test(right) &&
    /^[\p{L}_$][\p{L}\d_$]*$/u.test(s) &&
    !raw.trimEnd().endsWith(right.match(/^[\p{L}_$][\p{L}\d_$]*/u)![0])
  )
    return;
  return s;
}

// All offsets are UTF-16 code units, matching vscode.Position.character.
export function replacement(
  line: string,
  cursor: number,
  insert: string,
  selected?: { start: number; end: number; text: string }
) {
  if (selected) {
    const { start, end, text } = selected;
    if (start < 0 || start > cursor || end < cursor || end > line.length || !text || /[\r\n]/.test(text))
      return;
    const typed = line.slice(start, cursor);
    const full = typed + insert;
    if (!full.startsWith(text) || full === text || !text.startsWith(typed)) return;
    if (end > cursor && !text.endsWith(line.slice(cursor, end))) return;
    return { start, end, text: full };
  }
  const word = line.slice(Math.max(0, cursor - 256), cursor).match(/[\p{L}\p{N}_$]+$/u)?.[0] ?? '';
  return { start: cursor - word.length, end: cursor, text: word + insert };
}

export function variants(insert: string): string[] {
  const first = insert.split('\n')[0].trimEnd();
  return first.trim() && first !== insert ? [insert, first] : [insert];
}
