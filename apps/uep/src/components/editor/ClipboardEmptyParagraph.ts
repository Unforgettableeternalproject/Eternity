/**
 * TipTap 擴充：複製時讓剪貼簿 HTML 的空段落帶 <br>。
 * 裸的 <p></p> 貼到多數富文字目的地會塌掉；只影響剪貼簿序列化，
 * getHTML() 與儲存內容不變。
 */
import { Extension } from '@tiptap/core';
import { DOMSerializer, type Schema } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';

class ClipboardSerializer extends DOMSerializer {
  static forSchema(schema: Schema) {
    return new ClipboardSerializer(
      DOMSerializer.nodesFromSchema(schema),
      DOMSerializer.marksFromSchema(schema)
    );
  }

  serializeFragment(...args: Parameters<DOMSerializer['serializeFragment']>) {
    const result = super.serializeFragment(...args);
    // 巢狀內容以帶 target 的方式遞迴，最外層呼叫時一次處理即可
    if (!args[2]) {
      result.querySelectorAll('p:empty').forEach((paragraph) => {
        paragraph.appendChild(paragraph.ownerDocument.createElement('br'));
      });
    }
    return result;
  }
}

export const ClipboardEmptyParagraph = Extension.create({
  name: 'clipboardEmptyParagraph',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('clipboardEmptyParagraph'),
        props: {
          clipboardSerializer: ClipboardSerializer.forSchema(
            this.editor.schema
          ),
        },
      }),
    ];
  },
});
