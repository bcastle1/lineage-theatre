import { failureMessage } from './pac-film-failure.mjs';

// Format exact billionths of a dollar, including charges below a cent.
// Adding 30 individually safe amounts can exceed Number.MAX_SAFE_INTEGER.
function usd(nanos) {
  const digits = nanos.toString().padStart(10, '0');
  const cents = digits.slice(-9, -7), remainder = digits.slice(-7).replace(/0+$/, '');
  return '$' + digits.slice(0, -9) + '.' + cents + remainder;
}

export function falItemizedMessage(job) {
  if (job?.provider !== 'fal' || !['completed', 'failed'].includes(job.status)) return undefined;
  const failed = job.status === 'failed', billing = job.falBilling;
  const count = Array.isArray(job.scenes) ? job.scenes.length : 0;
  if (!count || count > 30) return 'Scene charges and film total unavailable.';
  if (billing === undefined) return failed ? failureMessage(job) : undefined;

  // The newer receipt list replaces the failure-time snapshot. Never print
  // individual charges from one lookup and a total from another.
  const reason = failed ? failureMessage(job, { includeCharges: false }) + '\n' : '';
  const charges = billing?.charges;
  if (billing?.version !== 1 || !Array.isArray(charges) || charges.length > count
    || (!failed && charges.length !== count))
    return reason + 'Scene charges and film total unavailable.';

  // One line per scene keeps even 30 full-precision amounts within PAC's
  // 1,000-character message limit, including the failure and review advice.
  const lines = [];
  let subtotal = 0n, confirmed = 0;
  for (const [i, charge] of charges.entries()) {
    if (charge === null) {
      lines.push((i + 1) + ' pending');
      continue;
    }
    if (!Number.isSafeInteger(charge) || charge < 0)
      return reason + 'Scene charges and film total unavailable.';
    subtotal += BigInt(charge);
    confirmed++;
    lines.push((i + 1) + ' ' + usd(BigInt(charge)));
  }

  if (lines.length) lines.unshift('Scene charges (USD)');
  if (!charges.length) lines.push('No scenes were submitted.');
  else if (charges.length + 1 === count) lines.push('Scene ' + count + ' was not submitted.');
  else if (charges.length < count) lines.push('Scenes ' + (charges.length + 1) + '–' + count + ' were not submitted.');
  if (confirmed === charges.length) lines.push('Film total ' + usd(subtotal) + ' USD.');
  else {
    if (confirmed) lines.push('Confirmed subtotal ' + usd(subtotal) + ' USD.');
    lines.push('Film total pending.');
  }
  return reason + lines.join('\n');
}
