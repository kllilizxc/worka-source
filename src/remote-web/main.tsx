import { createRoot } from 'react-dom/client';
import { OwnerPair } from './OwnerPair';
import '../web/generated.css';
import '../../sdk/runtime/src/design-tokens.css';
import './style.css';

const root = document.getElementById('root');
if (!root) throw new Error('Missing owner pairing root');
createRoot(root).render(<OwnerPair />);
