import { Dialog } from "@excalidraw/excalidraw/components/Dialog";
import React from "react";

import { atom, useAtom } from "../app-jotai";

import { CloudPanel } from "./CloudPanel";

import type { CloudPanelProps } from "./CloudPanel";

export const cloudDialogOpenAtom = atom(false);

export const CloudDialog = (props: CloudPanelProps) => {
  const [open, setOpen] = useAtom(cloudDialogOpenAtom);
  if (!open) {
    return null;
  }
  return (
    <Dialog size="small" title="云端文件" onCloseRequest={() => setOpen(false)}>
      <CloudPanel {...props} onOpen={() => setOpen(false)} />
    </Dialog>
  );
};
