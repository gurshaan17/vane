import type { AnchorHTMLAttributes } from 'react';
import { followLink } from './router.js';

export function Link({
  to,
  onClick,
  ...props
}: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) {
  return (
    <a
      {...props}
      href={to}
      onClick={(event) => {
        onClick?.(event);
        followLink(event, to);
      }}
    />
  );
}
