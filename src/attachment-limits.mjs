// Published with /api/state so the composer and all message paths share limits.
export const attachmentLimits = Object.freeze({
  documents: 32, images: 16, textMB: 1024, mediaMB: 100,
  messageChars: 2_000_000, imageMB: 4, totalImageMB: 32,
});

// Base64 images plus worst-case JSON escaping of the attached text.
export const messageBytes = (attachmentLimits.totalImageMB + 16) * 1024 * 1024;
export function messageCharLimit(message, base = 250000) {
  return typeof message === 'string' && message.includes('<attached_file ')
    ? Math.max(attachmentLimits.messageChars, base) : base;
}

// Last resort after optional context has been removed. Only shorten attachment
// bodies in the model projection. Keep owner instructions and stored files intact.
export function fitAttachmentExcerpts(task, excessBytes) {
  const pattern = /(<attached_file name="[^"]{0,120}"(?: info="[^"]{0,200}")?>\n)([\s\S]*?)(\n<\/attached_file>)/g;
  const marker = '\n[…excerpt to fit model context…]';
  const size = s => Buffer.byteLength(JSON.stringify(s)) - 2;
  const bodies = [];
  const strings = [task.objective, ...(task.followups || []).map(f => f.message)];
  for (const text of strings) {
    if (typeof text !== 'string' || !text.includes('<attached_file ')) continue;
    for (const [, , body] of text.matchAll(pattern)) bodies.push({ body, bytes: size(body) });
  }
  if (!bodies.length) return false;
  let budget = bodies.reduce((sum, b) => sum + b.bytes, 0) - excessBytes - 512;
  if (budget < bodies.length * (size(marker) + 8)) return false;
  const sorted = [...bodies].sort((a, b) => a.bytes - b.bytes);
  for (const [i, entry] of sorted.entries()) {
    const share = Math.floor(budget / (sorted.length - i));
    if (entry.bytes > share) {
      // Cap work at the available slice, even for multi-megabyte Unicode files.
      let n = share - size(marker);
      while (size(entry.body.slice(0, n)) + size(marker) > share) n = Math.floor(n * 0.8);
      if (/[\uD800-\uDBFF]/.test(entry.body.charAt(n - 1))) n--;
      entry.body = entry.body.slice(0, n) + marker;
    }
    budget -= size(entry.body);
  }
  let i = 0;
  const fit = text => typeof text === 'string' ? text.replace(pattern, (_, header, body, footer) =>
    header + bodies[i++].body + footer) : text;
  task.objective = fit(task.objective);
  if (task.followups) task.followups = task.followups.map(f => ({ ...f, message: fit(f.message) }));
  return true;
}
