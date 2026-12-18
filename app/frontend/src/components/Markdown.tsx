import { Fragment, ReactNode } from 'react';
import { Code2 } from 'lucide-react';

/**
 * Minimal renderer for Genie's answer text: paragraphs, "- " bullets, **bold**, `code`, | tables | and ``` fenced code.
 * Links show as their label. Fenced code (SQL, a chart spec) is collapsed so it never floods the summary.
 */
function inline(text: string): ReactNode[] {
  return text.replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1').split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**')) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('`') && part.endsWith('`')) return <code key={i} className="px-1 rounded bg-white/70 text-[0.85em]">{part.slice(1, -1)}</code>;
    return <Fragment key={i}>{part}</Fragment>;
  });
}

const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
const isTableRow = (t: string) => t.startsWith('|') && t.endsWith('|') && t.length > 1;
const isDivider = (t: string) => /^\|?[\s:|-]+\|?$/.test(t) && t.includes('-');

export default function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  let bullets: string[] = [];
  let table: string[][] = [];
  let code: string[] | null = null;
  let lang = '';
  const flush = () => {
    if (bullets.length) {
      blocks.push(
        <ul key={blocks.length} className="list-disc pl-5 space-y-0.5">
          {bullets.map((b, i) => <li key={i}>{inline(b)}</li>)}
        </ul>,
      );
      bullets = [];
    }
    if (table.length) {
      const [head, ...body] = table;
      blocks.push(
        <div key={blocks.length} className="overflow-x-auto">
          <table className="text-xs border-collapse">
            <thead>
              <tr>{head.map((c, i) => <th key={i} className="text-left font-medium px-2 py-1 border-b border-wyndham-blue/15">{inline(c)}</th>)}</tr>
            </thead>
            <tbody>
              {body.map((r, j) => (
                <tr key={j}>{r.map((c, i) => <td key={i} className="px-2 py-1 border-b border-gray-100 whitespace-nowrap">{inline(c)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      table = [];
    }
  };
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (code) {
      if (t.startsWith('```')) {
        blocks.push(
          <details key={blocks.length} className="rounded-lg bg-white/70 border border-wyndham-blue/10">
            <summary className="px-3 py-1.5 text-xs text-text-secondary cursor-pointer inline-flex items-center gap-1.5">
              <Code2 className="w-3.5 h-3.5" /> Code{lang ? ` (${lang})` : ''}
            </summary>
            <pre className="px-3 pb-3 text-[11px] font-mono text-text-secondary overflow-x-auto whitespace-pre-wrap">{code.join('\n')}</pre>
          </details>,
        );
        code = null;
      } else code.push(line);
      continue;
    }
    if (t.startsWith('```')) {
      flush();
      code = [];
      lang = t.slice(3).trim();
    } else if (isTableRow(t)) {
      if (bullets.length) flush();
      if (!isDivider(t)) table.push(cells(t));
    } else if (/^[-*] /.test(t)) {
      if (table.length) flush();
      bullets.push(t.slice(2));
    } else {
      flush();
      if (t) blocks.push(<p key={blocks.length}>{inline(t.replace(/^#{1,6}\s+/, ''))}</p>);
    }
  }
  // An unclosed fence still renders as code, not as raw lines.
  if (code) {
    blocks.push(<pre key={blocks.length} className="px-3 py-2 rounded-lg bg-white/70 text-[11px] font-mono text-text-secondary overflow-x-auto whitespace-pre-wrap">{code.join('\n')}</pre>);
  }
  flush();
  return <div className="space-y-2">{blocks}</div>;
}
