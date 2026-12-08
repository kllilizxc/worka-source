import { NATIVE_ENVELOPE } from '../native-conversation-contract';
import { installBootStatus } from './boot-status';

/** Installed by the immutable shell before any optional plugin is evaluated. */
const status = installBootStatus(window, NATIVE_ENVELOPE);
const page = window as Window & { __workaBootStatus?: typeof status };
page.__workaBootStatus = status;
window.addEventListener('pagehide', () => {
  status.dispose();
  if (page.__workaBootStatus === status) delete page.__workaBootStatus;
}, { once: true });
