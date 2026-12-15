import { toast } from "vue-sonner";

/** 只在结束编辑时补空串，保留用户用作占位的空格。 */
export function fillEmptyString(value: string, update: (value: string) => void) {
  if (value !== "") return;
  update("0");
  toast.warning("千星奇域会省略空字符串，已用 0 补充。如需留空，可以用空格替代。", {
    id: "dsfg-empty-string",
  });
}
