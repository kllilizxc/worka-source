import {defineNoteView} from "@realiz3r/worka-react";

export default defineNoteView({
  compact: () => import("./view-compact"),
  expanded: () => import("./view-expanded"),
  prerequisites: {configurationInView: true},
});
