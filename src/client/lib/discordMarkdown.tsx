import React from "react";

function isSafeHttpUrl(raw: string): boolean {
  return /^https?:\/\/[^\s<>]+$/i.test((raw || "").trim());
}

/**
 * Renderiza Markdown inline do Discord de forma segura em elementos React
 * (sem dangerouslySetInnerHTML):
 * `code`, [label](url), ***bold+italic***, **bold**, __underline__,
 * *italic*, _italic_, ~~strikethrough~~, ||spoiler|| e links http(s).
 */
export function renderDiscordInline(
  text: string,
  keyPrefix: string = "in"
): React.ReactNode[] {
  var nodes: React.ReactNode[] = [];
  var remaining = text || "";
  var idx = 0;

  var tokenRegex =
    /(`[^`\n]+`)|(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))|(\*\*\*([\s\S]+?)\*\*\*)|(\*\*([\s\S]+?)\*\*)|(__([\s\S]+?)__)|(~~([\s\S]+?)~~)|(\|\|([\s\S]+?)\|\|)|(\*([^*\n]+?)\*)|((?:^|(?<=[\s(]))_([^_\n]+?)_(?=$|[\s.,!?:;)]|$))|(https?:\/\/[^\s<]+)/;

  while (remaining.length > 0) {
    var m = tokenRegex.exec(remaining);
    if (!m) {
      nodes.push(remaining);
      break;
    }

    if (m.index > 0) {
      nodes.push(remaining.slice(0, m.index));
    }

    var tokenKey = keyPrefix + "-" + idx++;

    if (m[1]) {
      // Inline code `...`
      nodes.push(
        <code key={tokenKey} className="wh-dc-inline-code">
          {m[1].slice(1, -1)}
        </code>
      );
    } else if (m[2] && m[3] && m[4] && isSafeHttpUrl(m[4])) {
      // Masked link [label](https://...)
      nodes.push(
        <a
          key={tokenKey}
          href={m[4]}
          target="_blank"
          rel="noopener noreferrer"
          className="wh-dc-link"
        >
          {renderDiscordInline(m[3], tokenKey + "l")}
        </a>
      );
    } else if (m[5] && m[6] !== undefined) {
      // ***bold italic***
      nodes.push(
        <strong key={tokenKey}>
          <em>{renderDiscordInline(m[6], tokenKey + "bi")}</em>
        </strong>
      );
    } else if (m[7] && m[8] !== undefined) {
      // **bold**
      nodes.push(
        <strong key={tokenKey}>{renderDiscordInline(m[8], tokenKey + "b")}</strong>
      );
    } else if (m[9] && m[10] !== undefined) {
      // __underline__
      nodes.push(
        <u key={tokenKey}>{renderDiscordInline(m[10], tokenKey + "u")}</u>
      );
    } else if (m[11] && m[12] !== undefined) {
      // ~~strikethrough~~
      nodes.push(
        <s key={tokenKey}>{renderDiscordInline(m[12], tokenKey + "s")}</s>
      );
    } else if (m[13] && m[14] !== undefined) {
      // ||spoiler||
      nodes.push(
        <span key={tokenKey} className="wh-dc-spoiler" title="Spoiler">
          {renderDiscordInline(m[14], tokenKey + "sp")}
        </span>
      );
    } else if (m[15] && m[16] !== undefined) {
      // *italic*
      nodes.push(
        <em key={tokenKey}>{renderDiscordInline(m[16], tokenKey + "i")}</em>
      );
    } else if (m[17] && m[18] !== undefined) {
      // _italic_
      nodes.push(
        <em key={tokenKey}>{renderDiscordInline(m[18], tokenKey + "i2")}</em>
      );
    } else if (m[19] && isSafeHttpUrl(m[19])) {
      // Bare URL
      nodes.push(
        <a
          key={tokenKey}
          href={m[19]}
          target="_blank"
          rel="noopener noreferrer"
          className="wh-dc-link"
        >
          {m[19]}
        </a>
      );
    } else {
      nodes.push(m[0]);
    }

    remaining = remaining.slice(m.index + m[0].length);
  }

  return nodes;
}

/**
 * Renderiza Markdown completo do Discord (blocos de código ```, títulos #/##/###,
 * subtexto -#, citações > / >>>, listas - / * e formatação inline).
 */
export function renderDiscordMarkdown(text: string): React.ReactNode {
  var source = (text || "").replace(/\r\n/g, "\n");
  if (!source) return null;

  var blocks: React.ReactNode[] = [];
  var lines = source.split("\n");
  var i = 0;
  var blockIdx = 0;

  while (i < lines.length) {
    var line = lines[i];

    // Bloco de código cercado ```lang ... ```
    var fenceMatch = /^```([a-zA-Z0-9_+-]*)\s*$/.exec(line.trim());
    if (fenceMatch) {
      var codeLines: string[] = [];
      i++;
      while (i < lines.length && lines[i].trim() !== "```") {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length && lines[i].trim() === "```") {
        i++;
      }
      blocks.push(
        <pre key={"b-" + blockIdx++} className="wh-dc-codeblock">
          <code>{codeLines.join("\n")}</code>
        </pre>
      );
      continue;
    }

    // Citação multi-linha >>> (até o fim da mensagem, conforme spec do Discord)
    if (line.indexOf(">>> ") === 0 || line === ">>>") {
      var multiQuoteLines = [line.slice(line === ">>>" ? 3 : 4)].concat(lines.slice(i + 1));
      i = lines.length;
      blocks.push(
        <div key={"b-" + blockIdx++} className="wh-dc-quote">
          {multiQuoteLines.map(function (ql, qi) {
            return (
              <div key={"mq-" + qi}>
                {ql ? renderDiscordInline(ql, "mq-" + qi) : "\u00A0"}
              </div>
            );
          })}
        </div>
      );
      continue;
    }

    // Citação por linha > ...
    if (line.indexOf("> ") === 0 || line === ">") {
      var quoteLines: string[] = [];
      while (i < lines.length && (lines[i].indexOf("> ") === 0 || lines[i] === ">")) {
        quoteLines.push(lines[i] === ">" ? "" : lines[i].slice(2));
        i++;
      }
      var qKey = "b-" + blockIdx++;
      blocks.push(
        <div key={qKey} className="wh-dc-quote">
          {quoteLines.map(function (ql, qi) {
            return (
              <div key={qKey + "-" + qi}>
                {ql ? renderDiscordInline(ql, qKey + "-" + qi) : "\u00A0"}
              </div>
            );
          })}
        </div>
      );
      continue;
    }

    // Títulos #, ##, ### e subtexto -#
    var h3 = /^###\s+(.+)$/.exec(line);
    if (h3) {
      var h3Key = "b-" + blockIdx++;
      blocks.push(
        <div key={h3Key} className="wh-dc-h3">
          {renderDiscordInline(h3[1], h3Key)}
        </div>
      );
      i++;
      continue;
    }
    var h2 = /^##\s+(.+)$/.exec(line);
    if (h2) {
      var h2Key = "b-" + blockIdx++;
      blocks.push(
        <div key={h2Key} className="wh-dc-h2">
          {renderDiscordInline(h2[1], h2Key)}
        </div>
      );
      i++;
      continue;
    }
    var h1 = /^#\s+(.+)$/.exec(line);
    if (h1) {
      var h1Key = "b-" + blockIdx++;
      blocks.push(
        <div key={h1Key} className="wh-dc-h1">
          {renderDiscordInline(h1[1], h1Key)}
        </div>
      );
      i++;
      continue;
    }
    var sub = /^-#\s+(.+)$/.exec(line);
    if (sub) {
      var subKey = "b-" + blockIdx++;
      blocks.push(
        <div key={subKey} className="wh-dc-subtext">
          {renderDiscordInline(sub[1], subKey)}
        </div>
      );
      i++;
      continue;
    }

    // Lista com marcador (- item ou * item)
    var liMatch = /^(\s*)[-*]\s+(.+)$/.exec(line);
    if (liMatch) {
      var liKey = "b-" + blockIdx++;
      var indentLevel = Math.min(3, Math.floor(liMatch[1].length / 2));
      blocks.push(
        <div
          key={liKey}
          className="wh-dc-li"
          style={indentLevel > 0 ? { paddingLeft: 14 + indentLevel * 12 + "px" } : undefined}
        >
          <span className="wh-dc-li-bullet">•</span>
          {renderDiscordInline(liMatch[2], liKey)}
        </div>
      );
      i++;
      continue;
    }

    // Linha em branco
    if (!line.trim()) {
      blocks.push(<div key={"b-" + blockIdx++} className="wh-dc-spacer" />);
      i++;
      continue;
    }

    // Linha comum com formatação inline
    var pKey = "b-" + blockIdx++;
    blocks.push(
      <div key={pKey} className="wh-dc-line">
        {renderDiscordInline(line, pKey)}
      </div>
    );
    i++;
  }

  return blocks;
}
