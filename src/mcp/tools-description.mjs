/** A tool's description as `tools/list` shows it to `host`: a tool whose
 * wording depends on the client defines `descriptionFor(host)`; `description`
 * stays the host-less form. */
export function toolDescription(tool, host) {
  return typeof tool.descriptionFor === "function" ? tool.descriptionFor(host) : tool.description;
}
