import React from "react";

interface MarkdownPreviewProps {
  markdown: string;
}

function renderInline(text: string): React.ReactNode[] {
  var nodes: React.ReactNode[] = [];
  var regex = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)]+\))/g;
  var lastIndex = 0;
  var match: RegExpExecArray | null;
  var keyIdx = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    var token = match[0];
    if (token.charAt(0) === "`") {
      nodes.push(
        <code className="ws-code" key={"c-" + keyIdx++}>
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.slice(0, 2) === "**") {
      nodes.push(<strong key={"b-" + keyIdx++}>{token.slice(2, -2)}</strong>);
    } else if (token.charAt(0) === "[") {
      var sep = token.indexOf("](");
      var label = token.slice(1, sep);
      var href = token.slice(sep + 2, -1);
      nodes.push(
        <a
          key={"a-" + keyIdx++}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="ws-link-name"
        >
          {label}
        </a>
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

export function MarkdownPreview(props: MarkdownPreviewProps) {
  var content = (props.markdown || "").trim();
  if (!content) {
    return (
      <p className="module-desc">
        Este repositório não possui README.md disponível no Docker Hub.
      </p>
    );
  }

  var lines = content.split("\n");
  var elements: React.ReactNode[] = [];
  var i = 0;
  var blockKey = 0;

  while (i < lines.length) {
    var line = lines[i];

    // Bloco de código ```
    if (line.trim().indexOf("```") === 0) {
      var codeLines: string[] = [];
      i++;
      while (i < lines.length && lines[i].trim().indexOf("```") !== 0) {
        codeLines.push(lines[i]);
        i++;
      }
      i++;
      elements.push(
        <pre className="code-output md-code-block" key={"pre-" + blockKey++}>
          {codeLines.join("\n")}
        </pre>
      );
      continue;
    }

    var trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // Títulos
    if (trimmed.indexOf("### ") === 0) {
      elements.push(
        <h4 className="md-h4" key={"h4-" + blockKey++}>
          {renderInline(trimmed.slice(4))}
        </h4>
      );
      i++;
      continue;
    }
    if (trimmed.indexOf("## ") === 0) {
      elements.push(
        <h3 className="md-h3" key={"h3-" + blockKey++}>
          {renderInline(trimmed.slice(3))}
        </h3>
      );
      i++;
      continue;
    }
    if (trimmed.indexOf("# ") === 0) {
      elements.push(
        <h2 className="md-h2" key={"h2-" + blockKey++}>
          {renderInline(trimmed.slice(2))}
        </h2>
      );
      i++;
      continue;
    }

    // Lista não ordenada
    if (trimmed.indexOf("- ") === 0 || trimmed.indexOf("* ") === 0) {
      var listItems: React.ReactNode[] = [];
      while (
        i < lines.length &&
        (lines[i].trim().indexOf("- ") === 0 || lines[i].trim().indexOf("* ") === 0)
      ) {
        listItems.push(
          <li key={"li-" + i}>{renderInline(lines[i].trim().slice(2))}</li>
        );
        i++;
      }
      elements.push(
        <ul className="md-list" key={"ul-" + blockKey++}>
          {listItems}
        </ul>
      );
      continue;
    }

    // Parágrafo
    var paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim().length > 0 &&
      lines[i].trim().indexOf("```") !== 0 &&
      lines[i].trim().indexOf("#") !== 0 &&
      lines[i].trim().indexOf("- ") !== 0 &&
      lines[i].trim().indexOf("* ") !== 0
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }

    elements.push(
      <p className="md-p" key={"p-" + blockKey++}>
        {renderInline(paraLines.join(" "))}
      </p>
    );
  }

  return <div className="md-preview">{elements}</div>;
}
