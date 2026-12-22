// ToastStunt tries each parent subtree in declaration order. A shared ancestor
// is not a cycle. Keep an active path separately from completed subtrees.
export function dispatch<T extends string, V>(
  root: T, parents: (object: T) => T[], match: (object: T) => V | undefined, skipRoot = false
) {
  const seen = new Set<T>();
  const path: T[] = [];
  const stack: { id: T; leave?: boolean }[] = [{ id: root }];
  let cycleDetected = false;
  while (stack.length) {
    const { id, leave } = stack.pop()!;
    if (leave) {
      path.pop();
      continue;
    }
    if (seen.has(id)) {
      cycleDetected ||= path.includes(id);
      continue;
    }
    seen.add(id);
    path.push(id);
    const value = skipRoot && id === root ? undefined : match(id);
    if (value !== undefined) return { value, path, cycleDetected };
    stack.push({ id, leave: true });
    const list = parents(id);
    for (let i = list.length - 1; i >= 0; i--) stack.push({ id: list[i] });
  }
  return { value: undefined, path, cycleDetected };
}

export function callable(flags: unknown) {
  return typeof flags !== "number" || (flags & 4) !== 0;
}
