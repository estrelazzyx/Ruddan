/**
 * 地址是 `#guest`、但这个标签页里没有访客令牌时显示的页面：多半是在本机端口上打开了访客链接
 * （那条连接不走握手），或者是会话存储被清掉了。
 *
 * 相对路径 import 一律带扩展名。
 */
import type { JSX } from 'react';
import { Icon } from '../../app/shell/Icon.tsx';
import { Link } from '../../lib/router.ts';
import { useT } from '../../lib/i18n/index.ts';
import { guestMessages } from './messages.ts';
import './guest.css';

export default function GuestLinkPage(): JSX.Element {
  const t = useT();
  return (
    <div className="m-guest__notice m-guest__notice--inline">
      <Icon name="lock" size={28} />
      <h1>{t(guestMessages, 'localTitle')}</h1>
      <p>{t(guestMessages, 'localBody')}</p>
      <Link className="m-btn m-btn--primary" to="/threads">
        {t(guestMessages, 'openThreads')}
      </Link>
    </div>
  );
}
