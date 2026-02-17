function isSignoffWord(line: string): boolean {
  return /^(best|thanks|thank you|regards|sincerely|cheers|warmly)[,!]?$/i.test(String(line ?? "").trim());
}

function looksLikeName(line: string): boolean {
  const t = String(line ?? "").trim();
  if (!t) return false;
  return /^[A-Za-z][A-Za-z .'-]{1,39}$/.test(t);
}

export function ensureRecruiterSignature(bodyText: string | null | undefined, senderName = "Recruiter"): string {
  const normalized = String(bodyText ?? "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();

  const targetName = String(senderName || "Recruiter").trim() || "Recruiter";
  const targetSignoff = "Best,";

  if (lines.length === 0) return `${targetSignoff}\n${targetName}`;

  // Normalize existing explicit signoff.
  if (lines.length >= 2) {
    const last = lines[lines.length - 1].trim();
    const prev = lines[lines.length - 2].trim();
    if (isSignoffWord(prev) && looksLikeName(last)) {
      lines.splice(lines.length - 2, 2, targetSignoff, targetName);
      return lines.join("\n");
    }
  }

  // Replace lone signoff line.
  const tail = lines[lines.length - 1].trim();
  if (isSignoffWord(tail)) {
    lines.splice(lines.length - 1, 1, targetSignoff, targetName);
    return lines.join("\n");
  }

  // If body already ends with just the sender name, convert to canonical signoff.
  if (new RegExp(`^${targetName}$`, "i").test(tail)) {
    if (lines.length >= 2 && isSignoffWord(lines[lines.length - 2].trim())) {
      lines.splice(lines.length - 2, 2, targetSignoff, targetName);
      return lines.join("\n");
    }
  }

  return `${lines.join("\n")}\n\n${targetSignoff}\n${targetName}`;
}
