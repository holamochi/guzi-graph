import { z } from "zod/v4";

import {
  descriptions,
  toolSchemas,
} from "../../desktop/src/main/mcp-service.cjs";

// The tools of the desktop app that make sense without its window. Left out
// are plugins, playback, undo/redo and view controls, and closing documents.

const location = {
  workspaceId: z.string().min(1).max(64).optional(),
  folder: z.string().max(1000).optional(),
};
const LOCATION_HELP =
  "workspaceId (from list_canvases) is required only if there are several cloud workspaces; folder is a path such as 'papers/2026'.";

export const cloudSchemas = {
  get_capabilities: toolSchemas.get_capabilities,
  list_canvases: toolSchemas.list_canvases,
  create_canvas: toolSchemas.create_canvas.extend(location),
  open_canvas: toolSchemas.open_canvas,
  read_canvas: toolSchemas.read_canvas,
  apply_operations: toolSchemas.apply_operations,
  export_canvas: toolSchemas.export_canvas,
  save_canvas: toolSchemas.save_canvas,
  create_presentation: toolSchemas.create_presentation.extend(location),
  read_presentation: toolSchemas.read_presentation,
  update_presentation: toolSchemas.update_presentation,
  export_presentation: toolSchemas.export_presentation.extend({
    format: z.enum(["png", "svg"]),
  }),
  save_presentation: toolSchemas.save_presentation,
};

export type CloudCommand = keyof typeof cloudSchemas;

export const cloudDescriptions: Record<CloudCommand, string> = {
  get_capabilities:
    "Discover supported document kinds, tools, element types, operation schemas, defaults and limits before editing. Takes {}. All tools operate only on the cloud workspaces of this account.",
  list_canvases:
    "List the cloud workspaces of this account with their folders, canvases and presentations (documentId, path, title, revision, kind). Every listed file can be used directly by its documentId. Files in local workspaces are not included.",
  create_canvas: `Create an empty canvas {title,workspaceId?,folder?} in a cloud workspace and save it. ${LOCATION_HELP}`,
  open_canvas:
    "Find a canvas or presentation by the path that list_canvases reports and return its documentId and revision. Opening is optional: a documentId from list_canvases works everywhere.",
  read_canvas: descriptions.read_canvas,
  apply_operations: `${descriptions.apply_operations} In the cloud every successful call is saved immediately as a new revision.`,
  export_canvas: descriptions.export_canvas,
  save_canvas:
    "Cloud documents are saved by every change, so this only confirms the current revision of {documentId}.",
  create_presentation: `Create a presentation {title,sourceDocumentId?,workspaceId?,folder?} in a cloud workspace and save it. A source canvas supplies the first slide. ${LOCATION_HELP}`,
  read_presentation:
    "Read presentation {documentId}: deck revision, title, slide order and IDs. Use read_canvas {documentId,slideId} to inspect a slide before editing its elements.",
  update_presentation: `${descriptions.update_presentation} In the cloud every successful call is saved immediately; select has no effect because there is no window.`,
  export_presentation:
    "Export one slide {documentId,format:'png'|'svg',slideId?} of a presentation; without slideId the first slide. PDF export needs the desktop app. Image dimensions follow export_canvas limits.",
  save_presentation:
    "Cloud documents are saved by every change, so this only confirms the current revision of {documentId}.",
};
