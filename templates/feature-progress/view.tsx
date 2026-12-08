import {defineNoteView} from "@realiz3r/worka-react";

const branches = {compact: () => import("./view-compact"), expanded: () => import("./view-expanded")};
export const View = defineNoteView({...branches, prerequisites: false, recordKind: 'features'});
export default defineNoteView({...branches, recordKind: 'features'});
