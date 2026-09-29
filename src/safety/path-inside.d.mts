// Copied unchanged from CanvasTTY core (fix/agent-containment 57f5ca7, src/agent-runtime/path-inside.d.mts) for the base protection copy.
export function isPathInside(
  root: string,
  candidate: string,
  options?: { allowRoot?: boolean; platform?: NodeJS.Platform }
): boolean;
