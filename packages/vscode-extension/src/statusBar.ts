import * as vscode from 'vscode';
import type { LedgerResponse } from './daemonBridge';

export class ZerogravityStatusBar {
  private readonly item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.item.command = 'zerogravity.configureRoutes';
    this.item.text = '$(zap) ZG: 0 tok | 0 saved';
    this.item.tooltip = 'Zerogravity Token Ledger — click to switch Tier-1 / Tier-2 CLI route';
    this.item.show();
  }

  update(ledger: LedgerResponse, routeLabel?: string): void {
    const { summary, budget } = ledger;
    const saved = summary.tokensSavedEstimate.toLocaleString();
    const used = (summary.inputTokens + summary.outputTokens).toLocaleString();
    const icon =
      budget.state === 'blocked'
        ? '$(error)'
        : budget.state === 'warning'
          ? '$(warning)'
          : '$(zap)';

    this.item.text = `${icon} ZG: ${used} tok · ${summary.cacheHitPercent}% cache · ${saved} saved`;
    this.item.backgroundColor =
      budget.state === 'blocked'
        ? new vscode.ThemeColor('statusBarItem.errorBackground')
        : budget.state === 'warning'
          ? new vscode.ThemeColor('statusBarItem.warningBackground')
          : undefined;

    this.item.tooltip = [
      `Zerogravity Token Ledger (${routeLabel ?? 'CLI Router'})`,
      `Input: ${summary.inputTokens.toLocaleString()} | Cached: ${summary.cachedInputTokens.toLocaleString()} (${summary.cacheHitPercent}%)`,
      `Output: ${summary.outputTokens.toLocaleString()}`,
      `Tokens Saved Locally: ${saved}`,
      `Session Budget: ${budget.sessionUsed.toLocaleString()} / ${budget.sessionLimit.toLocaleString()} (${budget.state})`,
      'Click to configure Tier-1 / Tier-2 CLI routes.',
    ].join('\n');
  }

  setVisible(visible: boolean): void {
    if (visible) this.item.show();
    else this.item.hide();
  }

  dispose(): void {
    this.item.dispose();
  }
}
