/**
 * 共享 DOM 深度遍历脚本（@polaris/browser-scripts，W3-X3）：
 * 供 Desktop (Rust include_str!) 与 Phone (Android assets/browser-scripts/) 共同复用，
 * 穿透开放 Shadow DOM 与同源 iframe 收集节点。
 */
(function (root) {
  if (root.__POLARIS_DEEP_DOM__) return;
  root.__POLARIS_DEEP_DOM__ = {
    queryAllDeep: function (selector, startNode) {
      var results = [];
      var visited = new Set();
      function walk(node) {
        if (!node || visited.has(node)) return;
        visited.add(node);
        if (typeof node.querySelectorAll === 'function') {
          try {
            var matched = node.querySelectorAll(selector);
            for (var i = 0; i < matched.length; i++) results.push(matched[i]);
          } catch (_) {}
        }
        var children = node.children || [];
        for (var j = 0; j < children.length; j++) {
          var child = children[j];
          if (child.shadowRoot) walk(child.shadowRoot);
          if (child.tagName === 'IFRAME') {
            try {
              if (child.contentDocument) walk(child.contentDocument);
            } catch (_) {}
          }
          walk(child);
        }
      }
      walk(startNode || document);
      return results;
    },
  };
})(typeof window !== 'undefined' ? window : globalThis);
