import { Command, CommandItem, CommandList } from './ui/command.js';

export interface SlashSuggestionItem {
  name: string;
  label?: string;
  summary?: string;
  insert: string;
}

/**
 * Slash-command picker built on cmdk, split into a lazy chunk so initial page
 * load does not download cmdk until the member opens the `/` menu.
 */
export function SlashCommandMenu({
  id,
  label,
  suggestions,
  activeIndex,
  controlPending,
  onIndexChange,
  onSelect,
}: {
  id: string;
  label: string;
  suggestions: SlashSuggestionItem[];
  activeIndex: number;
  controlPending?: boolean;
  onIndexChange: (nextIndex: number) => void;
  onSelect: (index: number) => void;
}) {
  return (
    <Command
      label={label}
      value={suggestions[activeIndex]?.insert ?? ''}
      onValueChange={(next) => {
        const found = suggestions.findIndex((row) => row.insert === next);
        if (found >= 0) onIndexChange(found);
      }}
      shouldFilter={false}
      loop
    >
      <CommandList id={`${id}-picker`}>
        {suggestions.map((row, rowIndex) => (
          <CommandItem
            key={row.name}
            id={`${id}-option-${rowIndex}`}
            value={row.insert}
            disabled={controlPending}
            onSelect={() => onSelect(rowIndex)}
          >
            <span>{row.label}</span>
            {row.summary && <small className="text-xs">{row.summary}</small>}
          </CommandItem>
        ))}
      </CommandList>
    </Command>
  );
}
