import { Field } from './api';

/** First question when the thread is empty; agents.yaml can override per agent. {label} is the field list. */
export const STARTER = {
  measure: '{label} by month for the last 12 months',
  dimension: 'Key measures by {label} for the latest month',
};

/** "a", "a and b", "a, b and c" */
export const joinLabels = (labels: string[]) =>
  labels.length <= 1 ? labels.join('') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;

/**
 * One Genie question for a batch of queued fields, so several fields cost one query.
 * Follow-up: "Add RevPAR and ADR, and break that down by brand and region".
 * Empty thread: the dimension starter with every dimension (plus "and add <measures>"), else the measure starter.
 */
export function batchQuestion(
  fields: Field[],
  hasTurns: boolean,
  starters: { measure?: string | null; dimension?: string | null } = {},
): string {
  const measures = fields.filter(f => f.kind === 'measure');
  const dims = fields.filter(f => f.kind !== 'measure');
  const m = joinLabels(measures.map(f => (hasTurns || dims.length ? f.label.toLowerCase() : f.label)));
  const d = joinLabels(dims.map(f => f.label.toLowerCase()));
  if (hasTurns) {
    // A single field keeps the backend's own follow-up wording (Add {label} / Break that down by {label}).
    if (fields.length === 1) return fields[0].followup.replace('{label}', fields[0].label.toLowerCase());
    if (measures.length && dims.length) return `Add ${m}, and break that down by ${d}`;
    return measures.length ? `Add ${m}` : `Break that down by ${d}`;
  }
  if (dims.length) {
    const starter = starters.dimension || STARTER.dimension;
    // The dimension starter often names measures already (RevPAR, ADR and occupancy by ...): don't add those twice.
    const extra = joinLabels(measures.filter(f => !starter.toLowerCase().includes(f.label.toLowerCase())).map(f => f.label.toLowerCase()));
    const q = starter.replace('{label}', d);
    return extra ? `${q}, and add ${extra}` : q;
  }
  return (starters.measure || STARTER.measure).replace('{label}', m);
}
