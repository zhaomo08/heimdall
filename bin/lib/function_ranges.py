"""仅解析调用方已审核的内存快照，返回命名函数的字节范围，不再打开源文件。"""
import importlib
import json
import sys
from bisect import bisect_left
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
    # 统一使用源字节偏移，避开部分 Tree-sitter 绑定读取 Point 时的崩溃。
    source = text.encode()
    newlines = [i for i, c in enumerate(source) if c == 10]
    tree = parser.parse(source)
    stack = [tree.root_node]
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
        found.append(dict(symbol=source[name.start_byte:name.end_byte].decode(),
                          start=node.start_byte, end=node.end_byte,
                          line=bisect_left(newlines, node.start_byte) + 1,
                          endLine=bisect_left(newlines, node.end_byte) + 1))
    return found


if __name__ == "__main__":
    json.dump([ranges(*item) for item in json.load(sys.stdin)], sys.stdout)
