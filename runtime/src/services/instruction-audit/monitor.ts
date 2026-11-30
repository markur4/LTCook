import { watch, type FSWatcher } from 'node:fs';
import { isRepositoryPathVisible } from '../../repository/filesystem.js';

interface WatchedRoot {
  workspaces: Set<string>;
  watcher: FSWatcher;
}

/** Share filesystem watches across enrolled workspaces and coalesce directory notifications. */
export class InstructionAuditMonitor {
  private readonly roots = new Map<string, WatchedRoot>();
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly invalidate: (id: string) => void,
    private readonly changed: (id: string) => void,
    private readonly lost: (id: string) => void,
    private readonly debounceMs: number,
  ) {}

  follow(id: string, directories: readonly string[]): boolean {
    const wanted = new Set(directories);
    for (const [directory, entry] of this.roots) {
      if (wanted.has(directory)) continue;
      this.release(directory, entry, id);
    }
    let available = true;
    for (const directory of wanted) {
      const existing = this.roots.get(directory);
      if (existing) {
        existing.workspaces.add(id);
        continue;
      }
      try {
        const workspaces = new Set([id]);
        const watcher = watch(directory, { recursive: true, persistent: false }, (type, name) => {
          if (!workspaces.size || !this.roots.has(directory)) return;
          if (!name || instructionEvent(type, name))
            for (const workspace of workspaces) this.notify(workspace);
        });
        watcher.on('error', () => {
          if (this.roots.get(directory)?.watcher !== watcher) return;
          this.roots.delete(directory);
          watcher.close();
          for (const workspace of workspaces) this.lost(workspace);
        });
        this.roots.set(directory, { workspaces, watcher });
      } catch {
        available = false;
      }
    }
    return available;
  }

  notify(id: string): void {
    this.invalidate(id);
    this.queue(id);
  }

  queue(id: string): void {
    // Process sustained writes at bounded intervals instead of pushing the deadline back.
    if (this.pending.has(id)) return;
    this.pending.set(
      id,
      setTimeout(() => {
        this.pending.delete(id);
        this.changed(id);
      }, this.debounceMs),
    );
  }

  queued(id: string): boolean {
    return this.pending.has(id);
  }

  forget(id: string): void {
    clearTimeout(this.pending.get(id));
    this.pending.delete(id);
    for (const [directory, entry] of this.roots) this.release(directory, entry, id);
  }

  close(): void {
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    for (const { watcher } of this.roots.values()) watcher.close();
    this.roots.clear();
  }

  private release(directory: string, entry: WatchedRoot, id: string): void {
    if (!entry.workspaces.delete(id) || entry.workspaces.size) return;
    entry.watcher.close();
    this.roots.delete(directory);
  }
}

function instructionEvent(event: string, name: string): boolean {
  const file = name.replaceAll('\\', '/');
  return (
    isRepositoryPathVisible(file) &&
    (event === 'rename' || /(?:\.(?:md|mdx|txt)|(?:^|\/)catalog\.json)$/i.test(file))
  );
}
