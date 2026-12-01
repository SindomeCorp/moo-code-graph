import type { ExtractedVerbRecord } from "@sindomecorp/toaststunt-db-extractor";
import { join } from "node:path";
import { loadVerbs } from "../load/loadVerbs.js";
import { MooParser, type MooSyntaxNode } from "../parser/MooParser.js";
import { parseVerbCode } from "../parser/parseVerbCode.js";

export type PassOnlyVerbForm = "pass" | "return_pass";

export interface PassOnlyVerbFinding {
  verb: ExtractedVerbRecord;
  form: PassOnlyVerbForm;
  line: number;
  column: number;
}

export async function reportPassOnlyVerbs(extractDir: string): Promise<PassOnlyVerbFinding[]> {
  const parser = new MooParser();
  const findings: PassOnlyVerbFinding[] = [];
  for (const verb of await loadVerbs(extractDir)) {
    if (!verb.hasProgram || !verb.sourcePath) continue;
    const { tree } = await parseVerbCode(join(extractDir, verb.sourcePath), parser);
    const match = passOnlyStatement(tree.rootNode);
    if (match) {
      const { statement, form } = match;
      findings.push({ verb, form, line: statement.startPosition.row, column: statement.startPosition.column });
    }
  }
  return findings;
}

function passOnlyStatement(root: MooSyntaxNode): { statement: MooSyntaxNode; form: PassOnlyVerbForm } | undefined {
  if (root.hasError) return;
  const statements = root.namedChildren.filter((node) => node.type !== "comment");
  if (statements.length !== 1) return;
  const [statement] = statements;
  if (statement.type !== "expression_statement" && statement.type !== "return_statement") return;
  if (statement.namedChildCount !== 1) return;

  const call = statement.firstNamedChild!;
  if (call.type !== "pass_call") return;
  const args = call.childForFieldName("arguments");
  // Include punctuation in the arity check so a trailing comma is excluded.
  if (args?.type !== "argument_list" || args.childCount !== 3) return;

  const splice = args.firstNamedChild;
  if (splice?.type !== "splice_expression") return;
  const target = splice.firstNamedChild;
  if (target?.type !== "identifier" || target.text !== "args") return;

  return { statement, form: statement.type === "return_statement" ? "return_pass" : "pass" };
}
