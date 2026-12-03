import type { ReactNode } from 'react';
import type { ConnectionNotice } from './connection.js';
import { StatusIcon } from './Status.js';

export function Banner({
  notice,
  children,
}: {
  notice: ConnectionNotice;
  children?: ReactNode;
}) {
  return (
    <div
      className={`banner banner-${notice.level}`}
      role={notice.level === 'critical' ? 'alert' : 'status'}
    >
      <StatusIcon level={notice.level} />
      <div>
        <strong>{notice.title}</strong>
        <p>{notice.detail}</p>
        {children}
      </div>
    </div>
  );
}
