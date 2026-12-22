import type { MooSyntaxNode } from "../parser/MooParser.js";
import type { AccessKind } from "./types.js";

export function detectAccessKind(node: MooSyntaxNode): AccessKind {
  // Only the collection is mutated. Subscripts, bounds and receivers of
  // further property lookups are inputs, even inside an assignment target.
  let parent = node.parent;
  while ((parent?.type === "index_expression" || parent?.type === "range_expression") &&
      parent.childForFieldName("collection")?.id === node.id) {
    node = parent;
    parent = node.parent;
  }
  if (!parent) return "read";
  if ((parent.type === "assignment_statement" || parent.type === "assignment_expression") && parent.childForFieldName("left")?.id === node.id) {
    return "write";
  }
  return "read";
}
