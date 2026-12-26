"""仅解析调用方已审核的内存快照，返回命名函数的字节范围，不再打开源文件。"""
import importlib
import json
import sys
from functools import lru_cache

from tree_sitter import Language, Parser

LANGUAGES = {
    **dict.fromkeys(("js", "mjs", "cjs", "jsx"), "javascript"),
    **dict.fromkeys(("ts", "mts", "cts"), "typescript"),
    "tsx": "tsx", "py": "python", "java": "java", "rs": "rust", "go": "go",
}
FUNCTIONS = {"function_declaration", "function_definition", "method_definition",
             "generator_function_declaration", "method_declaration", "function_item",
             "constructor_declaration"}


@lru_cache(None)
def parser_for(language):
    module = "typescript" if language == "tsx" else language
    try:
        grammar = importlib.import_module("tree_sitter_" + module)
    except ModuleNotFoundError:
        return None
    factory = "language_" + language if module == "typescript" else "language"
    return Parser(Language(getattr(grammar, factory)()))


def ranges(ext, text):
    language = LANGUAGES.get(ext)
    parser = parser_for(language) if language else None
    if not parser:
        return None
    stack = [parser.parse(text.encode()).root_node]
    found = []
    while stack:
        node = stack.pop()
        stack.extend(reversed(node.named_children))
        if node.type in FUNCTIONS:
            name = node.child_by_field_name("name")
        elif node.type in {"variable_declarator", "public_field_definition", "pair"}:
            value = node.child_by_field_name("value")
            if not value or value.type not in {"arrow_function", "function_expression"}:
                continue
            name = node.child_by_field_name("name") or node.child_by_field_name("key")
        else:
            continue
        if not name or name.type not in {"identifier", "property_identifier", "field_identifier"}:
            continue
        if node.has_error or name.end_byte - name.start_byte > 160:
            continue
        found.append(dict(symbol=name.text.decode(), start=node.start_byte, end=node.end_byte,
                          line=node.start_point.row + 1, endLine=node.end_point.row + 1))
    return found


if __name__ == "__main__":
    json.dump([ranges(*item) for item in json.load(sys.stdin)], sys.stdout)
