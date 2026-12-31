export type TMovePathArgs = {
  from: string;
  to: string;
  message: string;
  isFolder: boolean;
  copy?: boolean;
};

export type TMoveResult = { sha?: string; count: number } | null;

type TRepoEntry = { path?: string; type?: string };

const trimSlashes = (value: string) => value.replace(/^\/+|\/+$/g, "");

export const normalizeMove = ({ from, to }: { from: string; to: string }) => {
  const source = trimSlashes(from);
  const target = trimSlashes(to);
  if (!source || !target)
    throw new Error("A source and a new name are needed.");
  if (source === target) throw new Error("The new name is the same.");
  return { source, target };
};

export const planMove = <T extends TRepoEntry>(
  entries: T[],
  args: { from: string; to: string },
): { entry: T; from: string; to: string }[] => {
  const { source, target } = normalizeMove(args);
  if (entries.some((entry) => entry.path === target)) {
    throw new Error(`"${target}" already exists.`);
  }

  const moves = entries.flatMap((entry) => {
    if (!entry.path || entry.type === "tree") return [];
    if (entry.path !== source && !entry.path.startsWith(`${source}/`)) {
      return [];
    }
    return [
      {
        entry,
        from: entry.path,
        to: `${target}${entry.path.slice(source.length)}`,
      },
    ];
  });
  if (moves.length === 0) {
    throw new Error(`"${source}" was not found in the repository.`);
  }
  return moves;
};
