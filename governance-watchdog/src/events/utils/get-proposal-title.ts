import { ProposalCreatedEvent } from "../types.js";

// Discord rejects a message whose embed title is empty or longer than this.
const MAX_TITLE_LENGTH = 256;

/**
 * Title from a proposal's JSON description, or `fallback` when it has none.
 * The proposer chooses the text, so it must never be able to stop the alert.
 */
export function getProposalTitle(
  event: Pick<ProposalCreatedEvent, "description">,
  fallback: string,
): string {
  let title = "";
  try {
    const parsed = JSON.parse(event.description) as { title?: unknown };
    // JSON can carry half of a surrogate pair, which is not valid Unicode.
    if (typeof parsed.title === "string") {
      title = parsed.title.toWellFormed().trim();
    }
  } catch {
    // Not JSON: use the fallback.
  }
  if (title === "") return fallback;
  if (title.length <= MAX_TITLE_LENGTH) return title;
  // Drop half an emoji at the cut: the JSON body must stay valid Unicode.
  const cut = title.slice(0, MAX_TITLE_LENGTH - 1);
  return `${cut.replace(/[\uD800-\uDBFF]$/, "")}…`;
}
