import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';

export interface TabDefinition<T extends string = string> {
  id: T;
  label: string;
  icon?: ReactNode;
  badge?: ReactNode;
}

export interface TabsProps<T extends string = string> {
  ariaLabel: string;
  tabs: readonly TabDefinition<T>[];
  activeTab: T;
  onTabChange: (tabId: T) => void;
  renderPanel: (tabId: T) => ReactNode;
  trailingSlot?: ReactNode;
}

export function Tabs<T extends string = string>({
  ariaLabel,
  tabs,
  activeTab,
  onTabChange,
  renderPanel,
  trailingSlot,
}: TabsProps<T>) {
  const baseId = useId();
  const tabRefs = useRef<Map<T, HTMLButtonElement>>(new Map());
  const resolvedActiveTab = tabs.some((t) => t.id === activeTab)
    ? activeTab
    : (tabs[0]?.id ?? activeTab);

  const [visitedTabs, setVisitedTabs] = useState<Set<T>>(() => new Set([resolvedActiveTab]));

  useEffect(() => {
    setVisitedTabs((prev) => {
      if (prev.has(resolvedActiveTab)) {
        return prev;
      }
      const next = new Set(prev);
      next.add(resolvedActiveTab);
      return next;
    });
  }, [resolvedActiveTab]);

  // A button in a panel can open another tab, which hides the button. Focus must not get lost then.
  useLayoutEffect(() => {
    const panel = document.activeElement?.closest<HTMLElement>('[role="tabpanel"]');
    if (panel?.hidden) {
      tabRefs.current.get(resolvedActiveTab)?.focus();
    }
  }, [resolvedActiveTab]);

  const selectAndFocus = (nextTab: T) => {
    onTabChange(nextTab);
    const btn = tabRefs.current.get(nextTab);
    if (btn) {
      btn.focus();
      btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (tabs.length === 0) {
      return;
    }

    if (event.key === 'ArrowRight') {
      event.preventDefault();
      const next = tabs[(index + 1) % tabs.length]!;
      selectAndFocus(next.id);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      const prev = tabs[(index - 1 + tabs.length) % tabs.length]!;
      selectAndFocus(prev.id);
    } else if (event.key === 'Home') {
      event.preventDefault();
      selectAndFocus(tabs[0]!.id);
    } else if (event.key === 'End') {
      event.preventDefault();
      selectAndFocus(tabs[tabs.length - 1]!.id);
    }
  };

  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-visor-border">
        <div
          role="tablist"
          aria-label={ariaLabel}
          className="flex overflow-x-auto"
        >
          {tabs.map((tab, idx) => {
            const isSelected = tab.id === resolvedActiveTab;
            const tabDomId = `${baseId}-tab-${tab.id}`;
            const panelDomId = `${baseId}-panel-${tab.id}`;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  if (el) {
                    tabRefs.current.set(tab.id, el);
                  } else {
                    tabRefs.current.delete(tab.id);
                  }
                }}
                id={tabDomId}
                type="button"
                role="tab"
                aria-selected={isSelected}
                aria-controls={panelDomId}
                tabIndex={isSelected ? 0 : -1}
                onClick={() => onTabChange(tab.id)}
                onKeyDown={(e) => handleKeyDown(e, idx)}
                className={`inline-flex min-h-11 flex-none cursor-pointer flex-col items-center gap-1 px-2 py-2 text-sm sm:flex-row sm:gap-2 sm:px-3.5 font-medium transition-colors [&>svg]:hidden [&>svg]:size-4 [&>svg]:shrink-0 sm:[&>svg]:block focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-visor-accent ${
                  isSelected
                    ? 'text-visor-accent'
                    : 'text-visor-muted hover:text-visor-fg'
                }`}
              >
                {tab.icon}
                <span>{tab.label}</span>
                {tab.badge}
              </button>
            );
          })}
        </div>
        {trailingSlot && <div className="flex items-center gap-2 py-1.5">{trailingSlot}</div>}
      </div>

      {tabs.map((tab) => {
        const isSelected = tab.id === resolvedActiveTab;
        const shouldRender = isSelected || visitedTabs.has(tab.id);
        const tabDomId = `${baseId}-tab-${tab.id}`;
        const panelDomId = `${baseId}-panel-${tab.id}`;
        return (
          <div
            key={tab.id}
            id={panelDomId}
            role="tabpanel"
            aria-labelledby={tabDomId}
            tabIndex={isSelected ? 0 : -1}
            hidden={!isSelected}
            className="focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-visor-accent"
          >
            {shouldRender && <div className="pt-4">{renderPanel(tab.id)}</div>}
          </div>
        );
      })}
    </div>
  );
}
