import { useEffect } from 'react';

const DEFAULT_TITLE = 'Control Plane Monitor';

export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = title;
    return () => {
      document.title = DEFAULT_TITLE;
    };
  }, [title]);
}
