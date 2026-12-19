// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// How an answer names a row of an Infino Cloud table, as infino_describe_table
// and infino_list_databases say it for each table.

import { ENGINE_ID_COLUMN, type TableShape } from "../platform/table-shape.js";

/** How an answer names a row. A row is cited by its link where the table
 * has one; an id looks a row up and names nothing a reader can open. */
export function rowCitation(shape: TableShape): string {
  const { keyColumn: key, linkColumn: link, titleColumn: title } = shape;
  const ids = key === ENGINE_ID_COLUMN ? `its ${ENGINE_ID_COLUMN}` : `its ${key} or ${ENGINE_ID_COLUMN}`;
  if (!link) {
    return `Cite no row by an id: ${ids} looks a row up and never goes in the answer as a reference - answer with the rows' own values.`;
  }
  const text = title
    ? `its ${title} as the text - [<${title}>](<${link}>) -`
    : `words naming the row as the text - [<the row>](<${link}>) -`;
  return (
    `Cite a row as a markdown link to its ${link}, with ${text} never by an id such as ${ids}. A row that came ` +
    `without its ${link} is named by ${title ? `its ${title}` : "its own values"}, never given a link it did not carry.`
  );
}
