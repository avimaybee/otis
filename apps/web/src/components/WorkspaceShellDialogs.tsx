import { CloseIcon } from './icons.js';
import { Overlay } from './Overlay.js';
import { Button } from './ui/button.js';
import { Input } from './ui/input.js';

export interface WorkspaceShellDialogsProps {
  renameTarget: { id: string; title: string } | null;
  renameTitle: string;
  renamingChat: boolean;
  onRenameTitleChange: (value: string) => void;
  onCloseRename: () => void;
  onConfirmRename: () => void;

  deleteTarget: { id: string; title: string } | null;
  deletingChat: boolean;
  onCloseDelete: () => void;
  onConfirmDelete: () => void;

  createWorkspaceOpen: boolean;
  newWorkspaceName: string;
  creatingWs: boolean;
  onNewWorkspaceNameChange: (value: string) => void;
  onCloseCreateWorkspace: () => void;
  onConfirmCreateWorkspace: () => void;

  shortcutsOpen?: boolean;
  onCloseShortcuts?: () => void;
}

const SHORTCUTS: Array<{ keys: string; label: string }> = [
  { keys: 'Ctrl / ⌘ + K', label: 'Search workspace & run quick actions' },
  { keys: 'Alt + N', label: 'Start a new conversation' },
  { keys: 'Alt + I', label: 'Toggle between Chat and Your information' },
  { keys: '↑ (empty chat)', label: 'Recall your previous message into draft' },
  { keys: 'Enter / Shift+Enter', label: 'Send message / insert newline (desktop)' },
  { keys: 'F2 / Enter / Tab', label: 'Edit & move cells in Your information' },
  { keys: 'Ctrl+C / Ctrl+V', label: 'Copy / paste cell ranges in Your information' },
  { keys: 'Esc', label: 'Dismiss active editor, panel, or dialog' },
  { keys: '?', label: 'Open keyboard shortcuts' },
];

/**
 * Shared workspace/conversation shell dialogs used by both Chat and Your information,
 * eliminating verbatim modal duplication and keeping shortcuts consistent everywhere.
 */
export function WorkspaceShellDialogs(props: WorkspaceShellDialogsProps) {
  return (
    <>
      {props.renameTarget && (
        <Overlay label="Rename conversation" className="otis-overlay--dialog" onClose={props.onCloseRename}>
          <div className="otis-dialog-card">
            <header className="otis-dialog-card__header">
              <h2 className="text-base font-medium">Rename conversation</h2>
              <Button variant="ghost" size="icon" type="button" className="otis-iconbutton" aria-label="Close" onClick={props.onCloseRename}>
                <CloseIcon />
              </Button>
            </header>
            <form
              className="otis-dialog-card__body"
              onSubmit={(e) => {
                e.preventDefault();
                props.onConfirmRename();
              }}
            >
              <div>
                <label htmlFor="rename-chat-input" className="text-sm font-medium">
                  Conversation title
                </label>
                <Input
                  id="rename-chat-input"
                  value={props.renameTitle}
                  onChange={(e) => props.onRenameTitleChange(e.target.value)}
                  className="mt-1"
                />
              </div>
              <footer className="otis-dialog-card__footer">
                <Button variant="ghost" size="sm" type="button" onClick={props.onCloseRename}>
                  Cancel
                </Button>
                <Button size="sm" type="submit" disabled={props.renamingChat || !props.renameTitle.trim()}>
                  {props.renamingChat ? 'Saving…' : 'Save'}
                </Button>
              </footer>
            </form>
          </div>
        </Overlay>
      )}

      {props.deleteTarget && (
        <Overlay label="Delete conversation" className="otis-overlay--dialog" onClose={props.onCloseDelete}>
          <div className="otis-dialog-card">
            <header className="otis-dialog-card__header">
              <h2 className="text-base font-medium">Delete conversation</h2>
              <Button variant="ghost" size="icon" type="button" className="otis-iconbutton" aria-label="Close" onClick={props.onCloseDelete}>
                <CloseIcon />
              </Button>
            </header>
            <div className="otis-dialog-card__body">
              <p className="text-sm text-muted-foreground">
                Are you sure you want to delete &ldquo;{props.deleteTarget.title || 'Untitled conversation'}&rdquo;? This conversation cannot be restored.
              </p>
              <footer className="otis-dialog-card__footer">
                <Button variant="ghost" size="sm" type="button" onClick={props.onCloseDelete}>
                  Cancel
                </Button>
                <Button variant="destructive" size="sm" type="button" disabled={props.deletingChat} onClick={props.onConfirmDelete}>
                  {props.deletingChat ? 'Deleting…' : 'Delete'}
                </Button>
              </footer>
            </div>
          </div>
        </Overlay>
      )}

      {props.createWorkspaceOpen && (
        <Overlay label="Create workspace" className="otis-overlay--dialog" onClose={props.onCloseCreateWorkspace}>
          <div className="otis-dialog-card">
            <header className="otis-dialog-card__header">
              <h2 className="text-base font-medium">Create workspace</h2>
              <Button variant="ghost" size="icon" type="button" className="otis-iconbutton" aria-label="Close" onClick={props.onCloseCreateWorkspace}>
                <CloseIcon />
              </Button>
            </header>
            <form
              className="otis-dialog-card__body"
              onSubmit={(e) => {
                e.preventDefault();
                props.onConfirmCreateWorkspace();
              }}
            >
              <div>
                <label htmlFor="new-ws-input" className="text-sm font-medium">
                  Workspace name
                </label>
                <Input
                  id="new-ws-input"
                  value={props.newWorkspaceName}
                  onChange={(e) => props.onNewWorkspaceNameChange(e.target.value)}
                  placeholder="e.g. Acme Studio"
                  className="mt-1"
                />
              </div>
              <footer className="otis-dialog-card__footer">
                <Button variant="ghost" size="sm" type="button" onClick={props.onCloseCreateWorkspace}>
                  Cancel
                </Button>
                <Button size="sm" type="submit" disabled={props.creatingWs || !props.newWorkspaceName.trim()}>
                  {props.creatingWs ? 'Creating…' : 'Create'}
                </Button>
              </footer>
            </form>
          </div>
        </Overlay>
      )}

      {props.shortcutsOpen && props.onCloseShortcuts && (
        <Overlay label="Keyboard shortcuts" className="otis-overlay--dialog" onClose={props.onCloseShortcuts}>
          <div className="otis-dialog-card">
            <header className="otis-dialog-card__header">
              <h2 className="text-base font-medium">Keyboard shortcuts</h2>
              <Button variant="ghost" size="icon" type="button" className="otis-iconbutton" aria-label="Close" onClick={props.onCloseShortcuts}>
                <CloseIcon />
              </Button>
            </header>
            <div className="otis-dialog-card__body">
              <ul className="space-y-2">
                {SHORTCUTS.map((item) => (
                  <li key={item.keys} className="flex items-center justify-between gap-4 text-sm border-b border-border pb-2 last:border-b-0 last:pb-0">
                    <span className="text-muted-foreground">{item.label}</span>
                    <kbd className="rounded-sm border border-border bg-muted px-2 py-1 font-mono text-xs text-foreground shrink-0">
                      {item.keys}
                    </kbd>
                  </li>
                ))}
              </ul>
              <footer className="otis-dialog-card__footer">
                <Button variant="outline" size="sm" type="button" onClick={props.onCloseShortcuts}>
                  Close
                </Button>
              </footer>
            </div>
          </div>
        </Overlay>
      )}
    </>
  );
}
