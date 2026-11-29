/* Systems Ninja — running chapter header & page number footer (web + print) */
(function () {
  "use strict";

  function escapeCssString(str) {
    return str
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\r?\n/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function isPrintPage() {
    return /(?:^|\/)print\.html$/i.test(window.location.pathname);
  }

  function setupPrintNamedPages() {
    var main = document.querySelector("#content main") || document.querySelector("main");
    if (!main || main.dataset.snPrintPrepared === "1") return;
    main.dataset.snPrintPrepared = "1";

    var children = Array.prototype.slice.call(main.childNodes);
    var sections = [];
    var current = null;

    function startSection(isCover, title) {
      var sec = document.createElement("section");
      sec.className = isCover ? "sn-print-cover" : "sn-print-chapter";
      sec.dataset.chapterTitle = title || "";
      sections.push(sec);
      current = sec;
      return sec;
    }

    // Anything before the first <h1> (the cover image) goes into the cover section
    startSection(true, "");

    for (var i = 0; i < children.length; i++) {
      var node = children[i];

      // Skip mdBook's empty break-before spacer divs — CSS named pages break automatically
      if (
        node.nodeType === 1 &&
        node.tagName === "DIV" &&
        node.childNodes.length === 0 &&
        /break-before:\s*page/i.test(node.getAttribute("style") || "")
      ) {
        continue;
      }

      if (node.nodeType === 1 && node.tagName === "H1") {
        var titleText = (node.textContent || "").replace(/\s+/g, " ").trim();
        startSection(false, titleText);
      }

      current.appendChild(node);
    }

    // Rebuild <main> with clean section wrappers
    main.innerHTML = "";
    var cssRules = [
      "@media print {",
      "  @page cover-page {",
      '    @top-left { content: ""; }',
      '    @top-center { content: ""; }',
      '    @top-right { content: ""; }',
      '    @bottom-left { content: ""; }',
      '    @bottom-center { content: ""; }',
      '    @bottom-right { content: ""; }',
      "  }",
      "  .sn-print-cover { page: cover-page; }"
    ];

    var chapterIndex = 0;
    for (var s = 0; s < sections.length; s++) {
      var sec = sections[s];
      if (!sec.childNodes.length) continue;

      if (!sec.classList.contains("sn-print-cover")) {
        chapterIndex += 1;
        var pageName = "sn-ch-" + chapterIndex;
        var label = escapeCssString(sec.dataset.chapterTitle || "Systems Ninja");
        if (label.length > 68) {
          label = label.slice(0, 65) + "...";
        }
        sec.style.page = pageName;
        cssRules.push(
          "  @page " + pageName + " {",
          '    @top-left { content: "SYSTEMS NINJA"; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; font-size: 7.5pt; font-weight: 600; letter-spacing: 0.08em; color: #64748b; }',
          '    @top-center { content: ""; }',
          '    @top-right { content: "' + label + '"; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; font-size: 7.5pt; font-style: italic; color: #475569; }',
          '    @bottom-left { content: ""; }',
          '    @bottom-center { content: "Page " counter(page) " of " counter(pages); font-family: Georgia, "Charter", "Cambria", serif; font-size: 8.5pt; color: #334155; }',
          '    @bottom-right { content: ""; }',
          "  }"
        );
      }

      main.appendChild(sec);
    }

    cssRules.push("}");

    var styleEl = document.createElement("style");
    styleEl.id = "sn-print-running-headers";
    styleEl.textContent = cssRules.join("\n");
    document.head.appendChild(styleEl);
  }

  function setupWebChrome() {
    var main = document.querySelector("#content main") || document.querySelector("main");
    if (!main || main.dataset.snWebPrepared === "1") return;
    main.dataset.snWebPrepared = "1";

    var h1 = main.querySelector("h1");
    var chapterTitle = h1 ? (h1.textContent || "").replace(/\s+/g, " ").trim() : document.title;

    // Determine page number from mdBook sidebar links (supports both mdBook 0.4 and 0.5)
    function findPagePosition() {
      var links = Array.prototype.slice
        .call(
          document.querySelectorAll(
            "#mdbook-sidebar ol.chapter li.chapter-item a[href], #sidebar ol.chapter li.chapter-item a[href]"
          )
        )
        .filter(function (a) {
          var href = a.getAttribute("href") || "";
          return href.length > 0 && href.charAt(0) !== "#";
        });
      var total = links.length;
      var current = 0;
      var pathFile = (window.location.pathname.split("/").pop() || "index.html").toLowerCase();

      for (var i = 0; i < links.length; i++) {
        if (links[i].classList.contains("active")) {
          current = i + 1;
          break;
        }
      }
      if (current === 0 && total > 0) {
        for (var j = 0; j < links.length; j++) {
          var hrefFile = (links[j].getAttribute("href") || "").split("/").pop().toLowerCase();
          if (hrefFile === pathFile) {
            current = j + 1;
            break;
          }
        }
      }
      return { current: current, total: total };
    }

    // Top running chapter banner
    var header = document.createElement("div");
    header.className = "sn-page-header";
    header.innerHTML =
      '<span class="sn-page-header-book">SYSTEMS NINJA</span>' +
      '<span class="sn-page-header-chapter"></span>';
    header.querySelector(".sn-page-header-chapter").textContent = chapterTitle;
    main.insertBefore(header, main.firstChild);

    // Bottom page number footer
    var footer = document.createElement("footer");
    footer.className = "sn-page-footer";
    footer.innerHTML =
      '<span class="sn-page-footer-chapter"></span>' +
      '<span class="sn-page-footer-page"></span>';
    footer.querySelector(".sn-page-footer-chapter").textContent = chapterTitle;
    var pageSpan = footer.querySelector(".sn-page-footer-page");
    main.appendChild(footer);

    function updatePageNumber() {
      var pos = findPagePosition();
      if (pos.total > 0 && pos.current > 0) {
        pageSpan.textContent = "Page " + pos.current + " of " + pos.total;
        return true;
      }
      return false;
    }

    if (!updatePageNumber()) {
      var scrollbox = document.querySelector("mdbook-sidebar-scrollbox");
      if (scrollbox && typeof MutationObserver !== "undefined") {
        var obs = new MutationObserver(function () {
          if (updatePageNumber()) obs.disconnect();
        });
        obs.observe(scrollbox, { childList: true, subtree: true });
      }
    }
  }

  function init() {
    if (isPrintPage()) {
      setupPrintNamedPages();
    } else {
      setupWebChrome();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
