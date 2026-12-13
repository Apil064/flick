import { useEffect, useRef } from 'react';

const titleStack: Array<{ id: symbol; value: string }> = [];
let baseDocumentTitle: string | null = null;

function syncDocumentTitle() {
  if (titleStack.length > 0) {
    document.title = titleStack[titleStack.length - 1].value;
  } else if (baseDocumentTitle !== null) {
    document.title = baseDocumentTitle;
  }
}

function removeEntry(id: symbol) {
  const index = titleStack.findIndex((entry) => entry.id === id);
  if (index !== -1) {
    titleStack.splice(index, 1);
  }
}

export function useDocumentTitle(title?: string | null) {
  const idRef = useRef<symbol>(Symbol('documentTitle'));

  useEffect(() => {
    const id = idRef.current;

    if (!title) {
      removeEntry(id);
      syncDocumentTitle();
      return;
    }

    const formatted = `${title} | Flick`;
    const existing = titleStack.find((entry) => entry.id === id);

    if (existing) {
      existing.value = formatted;
    } else {
      if (titleStack.length === 0) {
        baseDocumentTitle = document.title;
      }
      titleStack.push({ id, value: formatted });
    }

    syncDocumentTitle();
  }, [title]);

  useEffect(() => {
    const id = idRef.current;
    return () => {
      removeEntry(id);
      syncDocumentTitle();
    };
  }, []);
}
