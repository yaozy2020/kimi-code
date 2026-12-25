const LINKED_ASSET = /\b(?:src|href)="\.?(\/[^"?#]+\.(?:js|css))"/g;

export function linkedAssets(html: string): string[] {
  return [...new Set([...html.matchAll(LINKED_ASSET)].map((match) => match[1]!))];
}

export class RendererAssetTracker {
  private readonly sent = new Set<string>();
  private linked: readonly string[] | undefined;
  private finish: () => void = () => {};
  private readonly finished = new Promise<void>((resolve) => {
    this.finish = resolve;
  });

  pageSent(html: string): void {
    this.linked ??= linkedAssets(html);
    this.check();
  }

  assetSent(path: string): void {
    this.sent.add(path);
    this.check();
  }

  whenPageAssetsSent(): Promise<void> {
    return this.finished;
  }

  private check(): void {
    if (this.linked?.every((path) => this.sent.has(path)) === true) setImmediate(this.finish);
  }
}

export const rendererAssets = new RendererAssetTracker();
