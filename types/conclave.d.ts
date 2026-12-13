// Browser globals supplied by app.js and the deferred stage modules.
declare function api(path: string, options?: RequestInit): Promise<any>;
declare function openSettings(tab: string, options: { subtab: string }): void;
interface Window {
  G0DApp?: { getSelectedId?(): string | null; getSelectedData?(): { task?: { id: string, codeWorkspace?: { id: string } } } | null };
  openChatCode?(task: { id: string }): Promise<void>;
  G0DConclaveWorkflows: {
    mount(element: HTMLElement): void;
    reuseTeam(specialists: {slug: string, modelHint?: string}[]): boolean;
    getCrew(taskId: string): { assignments: Record<string, string>, contract: string, maxCalls: number } | null;
    getInput(): { workflowId: string, workflowAssignments: Record<string, string>, specialistCount?: number } | null;
    reset(): void;
  };
  G0DWorkerThread: {
    bind(dock: HTMLElement, correct: (action: string) => void,
      controlCrew: (worker: object, action: string, providerId?: string) => void): void;
    render(input: object): boolean;
    clear(): void;
    recipient(): string | undefined;
  };
}
