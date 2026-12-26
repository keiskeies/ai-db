import { AlertTriangle, Check, ChevronDown, Copy, Info, X } from 'lucide-react';
import {
  Children,
  Fragment,
  isValidElement,
  lazy,
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  Suspense,
  useState,
  type CSSProperties,
  type InputHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import type { Risk } from '@aidb/core';
import { useApp } from '../store';
import { t as tr } from '../i18n';

/** 当前打开的 Esc 层栈：最后压入的一层先响应 Escape，后压入的弹层不会被下面的弹层抢走按键。 */
interface EscLayer {
  onEscape: () => void;
  /** 是否接管 Tab 焦点陷阱（仅最上层接管者生效）。 */
  trapsFocus: boolean;
  panel: HTMLElement | null;
}
const escLayers: EscLayer[] = [];
const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

function topTrapLayer(): EscLayer | null {
  for (let i = escLayers.length - 1; i >= 0; i -= 1) {
    if (escLayers[i].trapsFocus) return escLayers[i];
  }
  return null;
}

/**
 * 非模态弹层（右键菜单等）登记 Esc：只有位于栈顶且没有被内层控件 preventDefault 时才触发。
 * 冒泡阶段监听，保证已经处理了 Escape 的组合框/输入框（preventDefault）不会被整层关闭。
 */
export function useEscLayer(active: boolean, onEscape: () => void) {
  const handlerRef = useRef(onEscape);
  handlerRef.current = onEscape;
  useEffect(() => {
    if (!active) return;
    const layer: EscLayer = { onEscape: () => handlerRef.current(), trapsFocus: false, panel: null };
    escLayers.push(layer);
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (escLayers[escLayers.length - 1] !== layer) return;
      event.preventDefault();
      layer.onEscape();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      const index = escLayers.indexOf(layer);
      if (index >= 0) escLayers.splice(index, 1);
    };
  }, [active]);
}

/**
 * 模态弹层的焦点与 Esc 管理：
 * - Esc 只关闭最上层弹层；内层控件 preventDefault（例如 Select 收起自己的菜单）时本层不关闭；
 * - Tab/Shift+Tab 在弹层内循环，焦点不会漏到背景（嵌套弹层时只有最上层弹层接管）；
 * - 打开时保留组件 autoFocus / 已经落进弹层的焦点，否则聚焦 initialFocus 指定的控件，再退到第一个可聚焦控件；
 * - 关闭时把焦点还给打开前的元素。
 */
export function useDialogFocus(
  panelRef: { current: HTMLElement | null },
  active: boolean,
  options: { onEscape: () => void; resetKey?: string | number | null; initialFocus?: () => HTMLElement | null },
) {
  const escapeRef = useRef(options.onEscape);
  escapeRef.current = options.onEscape;
  const initialFocusRef = useRef(options.initialFocus);
  initialFocusRef.current = options.initialFocus;
  const resetKey = options.resetKey;
  const lastResetRef = useRef(resetKey);
  useEffect(() => {
    const panel = panelRef.current;
    if (!active || !panel) return;
    const previous = document.activeElement as HTMLElement | null;
    const layer: EscLayer = { onEscape: () => escapeRef.current(), trapsFocus: true, panel };
    escLayers.push(layer);
    const focusable = () =>
      Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.getClientRects().length > 0);
    // 同一个弹层里换了一条新的确认（resetKey 改变）时要把焦点放回新弹层的初始位置；
    // 初次打开则保留 React autoFocus 已经落下的焦点，否则才主动聚焦 initialFocus / 第一个控件。
    const resetChanged = lastResetRef.current !== resetKey;
    lastResetRef.current = resetKey;
    if (resetChanged || !panel.contains(document.activeElement)) {
      const preferred = initialFocusRef.current?.();
      (preferred ?? focusable()[0] ?? panel).focus();
    }
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.defaultPrevented) return;
        if (escLayers[escLayers.length - 1] !== layer) return;
        event.preventDefault();
        layer.onEscape();
        return;
      }
      if (event.key !== 'Tab' || topTrapLayer() !== layer) return;
      const list = focusable();
      if (!list.length) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = list[0];
      const last = list[list.length - 1];
      const current = document.activeElement as HTMLElement | null;
      if (!current || !panel.contains(current)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && (current === first || current === panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && current === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      const index = escLayers.indexOf(layer);
      if (index >= 0) escLayers.splice(index, 1);
      if (previous?.isConnected) previous.focus?.();
    };
  }, [active, resetKey]);
}

export function Modal({
  title,
  children,
  footer,
  onClose,
  wide,
  className = '',
  icon,
  testId,
}: {
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  wide?: boolean;
  className?: string;
  icon?: ReactNode;
  testId?: string;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogFocus(panelRef, true, { onEscape: onClose });
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={panelRef}
        tabIndex={-1}
        className={`modal ${wide ? 'wide' : ''} ${className}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={testId}
      >
        <div className="modal-head">
          <h2 id={titleId}>
            {icon}
            {title}
          </h2>
          <button className="icon-btn" onClick={onClose} aria-label={tr("关闭")}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </div>
    </div>
  );
}

/**
 * 非登录场景的密钥输入框。
 * 浏览器会忽略密码框的 autocomplete="off"，因此统一用 new-password + 非登录语义，
 * 并给主流密码管理器显式忽略标记；避免连接密码/机器人 Token/API Key 被网站凭据回填。
 */
export function SecretInput({ className = 'input', name, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return (
    <input
      {...props}
      type="password"
      className={className}
      name={name ?? `aidb-secret-${id.replace(/:/g, '')}`}
      autoComplete="new-password"
      autoCapitalize="off"
      autoCorrect="off"
      data-form-type="other"
      data-lpignore="true"
      data-1p-ignore="true"
      data-bwignore="true"
      spellCheck={false}
    />
  );
}

export function RiskBadge({ risk }: { risk?: Risk | string }) {
  if (!risk) return null;
  const label: Record<string, string> = { read: 'READ', write: 'WRITE', ddl: 'DDL', destructive: 'DANGER', dynamic: 'SQL' };
  return <span className={`badge ${risk}`}>{label[risk] ?? risk}</span>;
}

export function Spinner() {
  return <span className="spinner" aria-label="loading" />;
}

/**
 * 下拉项/分组只是给 Select 读取的声明式标记，本身不产生 DOM：
 * 展开的菜单由 Select 用主题自己画，原生 select 的弹层是系统渲染的，换肤跟不上。
 */
export function Option({ value, children, disabled }: { value: string | number; children?: ReactNode; disabled?: boolean }) {
  return null;
}

export function OptGroup({ label, children }: { label: string; children?: ReactNode }) {
  return null;
}

export interface SelectChangeEvent {
  target: { value: string };
}

type SelectItem = { kind: 'item'; value: string; label: ReactNode; text: string; disabled: boolean };
type SelectNode = SelectItem | { kind: 'group'; label: ReactNode };

function readSelectNodes(children: ReactNode, out: SelectNode[] = []): SelectNode[] {
  for (const node of Children.toArray(children)) {
    if (!isValidElement(node)) continue;
    const props = node.props as Record<string, unknown>;
    if (node.type === OptGroup) {
      out.push({ kind: 'group', label: props.label as ReactNode });
      readSelectNodes(props.children as ReactNode, out);
    } else if (node.type === Option) {
      const value = String(props.value ?? '');
      const child = props.children as ReactNode;
      // 搜索匹配只看纯文本；富文本标签回退到 value，避免拿 ReactNode 去 includes
      const text = typeof child === 'string' || typeof child === 'number' ? String(child) : value;
      out.push({ kind: 'item', value, label: child ?? value, text, disabled: Boolean(props.disabled) });
    }
  }
  return out;
}

/** 把扁平节点切成分段（分组头 + 其下选项），搜索过滤时据此决定分组头留不留。 */
function segmentNodes(nodes: SelectNode[]): { group: ReactNode | null; items: SelectItem[] }[] {
  const segments: { group: ReactNode | null; items: SelectItem[] }[] = [];
  let cur: { group: ReactNode | null; items: SelectItem[] } = { group: null, items: [] };
  for (const node of nodes) {
    if (node.kind === 'group') {
      if (cur.group !== null || cur.items.length) segments.push(cur);
      cur = { group: node.label, items: [] };
    } else {
      cur.items.push(node);
    }
  }
  segments.push(cur);
  return segments;
}

interface SelectProps {
  value: string | number;
  onChange: (event: SelectChangeEvent) => void;
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  title?: string;
  placeholder?: string;
  disabled?: boolean;
  /** 弹层顶部的匹配搜索框；选项很少还嫌占地方时传 false 关掉。 */
  search?: boolean;
  [dataAttribute: `data-${string}`]: unknown;
}

/** 与原生 select 同签名的自定义下拉：value/onChange/data-testid 照旧，弹层走主题样式。 */
export function Select({ value: rawValue, onChange, children, className = '', style, title, placeholder, disabled = false, search = true, ...rest }: SelectProps) {
  const value = String(rawValue);
  const nodes = useMemo(() => readSelectNodes(children), [children]);
  const items = useMemo(() => nodes.filter((node): node is SelectItem => node.kind === 'item'), [nodes]);
  const selected = items.find((item) => item.value === value);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  // 键盘光标记「选项 value」而不是下标：过滤后列表长度会变，按下标会串位
  const [focusValue, setFocusValue] = useState<string | null>(null);
  const [box, setBox] = useState({ left: 0, top: 0, minWidth: 0 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Esc 分层：有搜索框时由菜单自己的 onKeyDown 处理（preventDefault 后本层不触发）；
  // 不带搜索框的 Select 焦点留在触发按钮上，菜单的 onKeyDown 收不到 Esc，
  // 必须登记为独立一层，否则会一路冒泡把外层弹窗一起关掉。
  useEscLayer(open, () => {
    setOpen(false);
    triggerRef.current?.focus();
  });

  // 选项一多就自带匹配搜索：按选项文本或 value 做子串过滤（不区分大小写）
  const showSearch = search !== false && items.length >= 8;
  const q = query.trim().toLowerCase();
  const segments = useMemo(() => segmentNodes(nodes), [nodes]);
  // 选项文本、value 之外，分组名也参与匹配：命中分组名（如「向量」）时整组可见
  const visible = useMemo(() => {
    if (!q) return items;
    const out: SelectItem[] = [];
    for (const segment of segments) {
      const groupHit = typeof segment.group === 'string' && segment.group.toLowerCase().includes(q);
      for (const item of segment.items) {
        if (groupHit || item.text.toLowerCase().includes(q) || item.value.toLowerCase().includes(q)) out.push(item);
      }
    }
    return out;
  }, [items, segments, q]);
  const visibleSet = useMemo(() => new Set(visible), [visible]);

  const place = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const menu = menuRef.current;
    const width = menu?.offsetWidth ?? Math.max(rect.width, 160);
    const height = menu?.offsetHeight ?? 0;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const fitsBelow = rect.bottom + 4 + height <= window.innerHeight - 8;
    const top = height && !fitsBelow ? Math.max(8, rect.top - height - 4) : rect.bottom + 4;
    setBox((prev) => (prev.left === left && prev.top === top && prev.minWidth === rect.width ? prev : { left, top, minWidth: rect.width }));
  }, []);

  const openMenu = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || disabled) return;
    const rect = trigger.getBoundingClientRect();
    setBox({ left: rect.left, top: rect.bottom + 4, minWidth: rect.width });
    setQuery('');
    setFocusValue(value);
    setOpen(true);
  }, [disabled, value]);

  const choose = useCallback(
    (next: string) => {
      setOpen(false);
      if (next !== value) onChange({ target: { value: next } });
      triggerRef.current?.focus();
    },
    [onChange, value],
  );

  useLayoutEffect(() => {
    if (!open) return;
    place();
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, place]);

  // 键盘光标指向「当前聚焦选项的 value」；过滤后原值不在列表里就回落到第一个可选项
  const activeIndex = useMemo(() => {
    if (focusValue !== null) {
      const index = visible.findIndex((item) => item.value === focusValue && !item.disabled);
      if (index >= 0) return index;
    }
    return visible.findIndex((item) => !item.disabled);
  }, [visible, focusValue]);
  const focusTarget = activeIndex >= 0 && visible[activeIndex] ? visible[activeIndex].value : null;

  // 过滤会让弹层高度变化：重新定位（含上翻），并把键盘光标项滚进可视区
  useLayoutEffect(() => {
    if (!open) return;
    place();
  }, [open, q, place]);
  useEffect(() => {
    if (!open || focusTarget === null) return;
    menuRef.current
      ?.querySelector<HTMLElement>(`[data-value="${CSS.escape(focusTarget)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [open, focusTarget]);

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // 中文输入法组词期间不抢键（Enter/空格属于候选选择，Escape 属于取消组词）
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    if (event.key === 'Tab') {
      setOpen(false);
      return;
    }
    const typing = showSearch && event.target === searchInputRef.current;
    const move = (from: number, direction: number) => {
      for (let index = from + direction; index >= 0 && index < visible.length; index += direction) {
        if (!visible[index].disabled) return visible[index].value;
      }
      return focusTarget;
    };
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setFocusValue(move(activeIndex, event.key === 'ArrowDown' ? 1 : -1));
      return;
    }
    // 搜索框里 Home/End 留给移动文本光标
    if (!typing && (event.key === 'Home' || event.key === 'End')) {
      event.preventDefault();
      const item = event.key === 'Home' ? visible.find((entry) => !entry.disabled) : [...visible].reverse().find((entry) => !entry.disabled);
      if (item) setFocusValue(item.value);
      return;
    }
    // 空格要能打进搜索框；只有焦点不在搜索框时才当作「选中」
    if (event.key === 'Enter' || (event.key === ' ' && !typing)) {
      event.preventDefault();
      const item = visible[activeIndex];
      if (item && !item.disabled) choose(item.value);
    }
  };
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`select select-trigger ${open ? 'open' : ''} ${className}`}
        style={style}
        title={title}
        disabled={disabled}
        data-value={value}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            openMenu();
          }
        }}
        {...rest}
      >
        <span className="select-label">{selected ? selected.label : value || placeholder || ''}</span>
        <ChevronDown size={11} className="select-caret" />
      </button>
      {open ? (
        <div
          ref={menuRef}
          className={`select-menu${showSearch ? ' select-menu-searchable' : ''}`}
          style={{ left: box.left, top: box.top, minWidth: box.minWidth }}
          role="listbox"
          tabIndex={-1}
          // 有搜索框时焦点归输入框（打字即过滤），没有才让菜单自己拿焦点
          autoFocus={!showSearch}
          aria-label={title}
          onKeyDown={onMenuKeyDown}
          data-testid={typeof rest['data-testid'] === 'string' ? `${rest['data-testid']}-menu` : undefined}
        >
          {showSearch ? (
            /* sticky 在菜单顶部：滚动时搜索框不动；不带 data-value，选项枚举逻辑不会误认成选项 */
            <div className="select-search">
              <input
                ref={searchInputRef}
                className="select-search-input"
                type="text"
                placeholder={tr('输入关键词')}
                aria-label={tr('输入关键词')}
                value={query}
                autoFocus
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setQuery(event.target.value)}
                // 按键不在这拦：冒泡给菜单的 onMenuKeyDown，方向键直接走选项
              />
            </div>
          ) : null}
          {segments.map((segment, index) => {
            const itemsInSegment = segment.items.filter((item) => visibleSet.has(item));
            if (!itemsInSegment.length) return null;
            return (
              <Fragment key={`s_${index}`}>
                {segment.group !== null ? <div className="select-group">{segment.group}</div> : null}
                {itemsInSegment.map((node, itemIndex) => {
                  const isSelected = node.value === value;
                  const active = focusTarget !== null && node.value === focusTarget;
                  return (
                    <button
                      key={`${node.value}_${index}_${itemIndex}`}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      disabled={node.disabled}
                      data-value={node.value}
                      className={`select-menu-item ${isSelected ? 'active' : ''} ${active ? 'cursor' : ''}`}
                      // 按下不抢焦点：搜索框失焦后输入法组词、滚动位置都会丢
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => choose(node.value)}
                    >
                      <span className="select-item-label truncate">{node.label}</span>
                      {isSelected ? <Check size={11} /> : null}
                    </button>
                  );
                })}
              </Fragment>
            );
          })}
          {!visible.length ? <div className="select-empty">{tr('无结果')}</div> : null}
        </div>
      ) : null}
    </>
  );
}

/**
 * 可输入下拉（combobox）：datalist 的建议列表由系统绘制，暗色面板上会弹白底，
 * 且不吃主题。这里保留自由输入，建议列表换成应用自绘。
 */
export function Combo({
  value,
  onChange,
  options,
  className = '',
  style,
  placeholder,
  disabled = false,
  ...rest
}: {
  value: string;
  onChange: (event: { target: { value: string } }) => void;
  options: string[];
  className?: string;
  style?: CSSProperties;
  placeholder?: string;
  disabled?: boolean;
  [dataAttribute: `data-${string}`]: unknown;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [box, setBox] = useState({ left: 0, top: 0, minWidth: 0 });

  const matches = useMemo(() => {
    const query = value.trim().toLowerCase();
    const list = query ? options.filter((option) => option.toLowerCase().includes(query)) : options;
    return list.slice(0, 60);
  }, [options, value]);

  const place = useCallback(() => {
    const input = inputRef.current;
    if (!input) return;
    const rect = input.getBoundingClientRect();
    const menu = menuRef.current;
    const width = menu?.offsetWidth ?? rect.width;
    const height = menu?.offsetHeight ?? 0;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const fitsBelow = rect.bottom + 4 + height <= window.innerHeight - 8;
    const top = height && !fitsBelow ? Math.max(8, rect.top - height - 4) : rect.bottom + 4;
    setBox((prev) => (prev.left === left && prev.top === top && prev.minWidth === rect.width ? prev : { left, top, minWidth: rect.width }));
  }, []);

  const commit = useCallback(
    (next: string) => {
      setOpen(false);
      onChange({ target: { value: next } });
      inputRef.current?.focus();
    },
    [onChange],
  );

  useLayoutEffect(() => {
    if (!open) return;
    place();
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (inputRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, place]);

  const show = () => {
    if (disabled || !matches.length) return;
    setCursor(0);
    setOpen(true);
  };

  return (
    <div className={`combo ${open ? 'open' : ''} ${className}`} style={style}>
      <input
        ref={inputRef}
        className="input"
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => {
          onChange(event);
          show();
        }}
        onFocus={show}
        onKeyDown={(event) => {
          if (!open) {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') show();
            return;
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            setOpen(false);
            return;
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setCursor((prev) => Math.min(matches.length - 1, Math.max(0, prev + (event.key === 'ArrowDown' ? 1 : -1))));
            return;
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            const picked = matches[cursor];
            if (picked) commit(picked);
          }
        }}
        {...rest}
      />
      <ChevronDown size={11} className="combo-caret" />
      {open ? (
        <div ref={menuRef} className="select-menu combo-menu" style={{ left: box.left, top: box.top, minWidth: box.minWidth }} role="listbox">
          {matches.map((option, index) => (
            <button
              key={option}
              type="button"
              role="option"
              aria-selected={option === value}
              className={`select-menu-item ${option === value ? 'active' : ''} ${index === cursor ? 'cursor' : ''}`}
              // 按下不抢焦点：否则输入框先失焦、菜单被关，这次点击就落空了
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => commit(option)}
            >
              <span className="select-item-label truncate">{option}</span>
              {option === value ? <Check size={11} /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export interface StateAction {
  label: string;
  onClick: () => void;
  primary?: boolean;
  icon?: ReactNode;
}

function StateActions({ actions, testId }: { actions: StateAction[]; testId: string }) {
  return (
    <div className="state-actions">
      {actions.map((action, index) => (
        <button
          key={index}
          className={`btn ${action.primary ? 'primary' : 'ghost'} small`}
          onClick={action.onClick}
          data-testid={`${testId}-action-${index}`}
        >
          {action.icon} {action.label}
        </button>
      ))}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  children,
  actions,
}: {
  icon: ReactNode;
  title: string;
  children?: ReactNode;
  actions?: StateAction[];
}) {
  return (
    <div className="empty-state" data-testid="empty-state">
      <div>
        <div className="icon">{icon}</div>
        <h3>{title}</h3>
        {children ? <p>{children}</p> : null}
        {actions?.length ? <StateActions actions={actions} testId="empty-state" /> : null}
      </div>
    </div>
  );
}

/**
 * 加载中态：与空态/错误态同源（同一块 .state-block 骨架），统一图标尺寸与节奏。
 * 规则：加载中必须写明「正在做什么」（例如「正在读取库结构…」），而不是空态文案。
 */
export function LoadingState({ label }: { label?: string }) {
  return (
    <div className="state-block loading-block" data-testid="loading-state">
      <div>
        <div className="icon">
          <span className="spinner" aria-label="loading" />
        </div>
        <p>{label ?? tr("加载中…")}</p>
      </div>
    </div>
  );
}

/**
 * 错误态：必须给原始信息（错误码/报文）+ 排查建议 + 主/次动作（重试/编辑）。
 * 不允许只有一句「出错了」——那是把用户留在原地。
 */
export function ErrorState({
  title,
  detail,
  hint,
  actions,
  icon,
}: {
  title?: string;
  detail?: string;
  hint?: string;
  actions?: StateAction[];
  icon?: ReactNode;
}) {
  return (
    <div className="state-block error-state" data-testid="error-state">
      <div>
        <div className="icon danger">{icon ?? <AlertTriangle size={20} />}</div>
        <h3>{title ?? tr("出错了")}</h3>
        {detail ? <p className="mono detail" data-testid="error-state-detail">{detail}</p> : null}
        {hint ? <p className="hint" data-testid="error-state-hint">{hint}</p> : null}
        {actions?.length ? <StateActions actions={actions} testId="error-state" /> : null}
      </div>
    </div>
  );
}

export function CopyButton({ text, small = true }: { text: string; small?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className={`btn ghost ${small ? 'small' : ''}`}
      onClick={async (e) => {
        e.stopPropagation();
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        } catch {
          /* clipboard may be blocked */
        }
      }}
      title="copy"
    >
      {copied ? <Check size={12} /> : <Copy size={12} />}
    </button>
  );
}

const MarkdownBody = lazy(() => import('./MarkdownBody'));

// children 是纯字符串：memo 浅比较即可在文本未变时跳过 react-markdown 重解析。
// 历史消息因此只在内容真正变化时解析一次；live 消息每次 flush 解析一次。
export const Markdown = memo(function Markdown({ children }: { children: string }) {
  return (
    <div className="prose">
      <Suspense fallback={<Spinner />}>
        <MarkdownBody>{children}</MarkdownBody>
      </Suspense>
    </div>
  );
});

/**
 * 「最后一条 toast」的读屏播报状态（docs/36 §4.3）。
 *
 * toast 容器是 fixed 布局、按到达顺序在列尾追加，读屏对「新出现的节点」播报最可靠；
 * 容器整体挂 aria-live 会把重排/删除也念出来。所以播报走两个 sr-only 区，只呈现
 * 「当前最后一条」：错误级进 assertive、其余进 polite，同一时刻至多一个区非空（互斥
 * 即去重，不会同句双声道）。按 id 记录防止计数合并（×N）等原地更新触发重播。
 */
function useToastAnnouncements(): { assertive: string; polite: string } {
  const toasts = useApp((s) => s.toasts);
  const last = toasts[toasts.length - 1];
  const announced = useRef<{ id: string; text: string } | null>(null);
  if (last && announced.current?.id !== last.id) {
    // P3-2：detail 常是驱动返回的英文原文，用全角逗号直接拼成一句会中英混排；用冒号分隔更清楚。
    announced.current = { id: last.id, text: [last.message, last.detail].filter(Boolean).join(': ') };
  }
  // last 为空时两边 id 同为 undefined 会误判相等，ref 还是 null 就 .text 崩溃（首帧零 toast 必现）。
  const current = last && announced.current?.id === last.id ? announced.current.text : '';
  const isError = last?.kind === 'error';
  return { assertive: isError ? current : '', polite: isError ? '' : current };
}

export function Toasts() {
  const toasts = useApp((s) => s.toasts);
  const dismiss = useApp((s) => s.dismissToast);
  const { assertive, polite } = useToastAnnouncements();
  return (
    // 容器本身不挂 aria-live（见 useToastAnnouncements 注释），播报走下面两个 sr-only 区。
    <div className="toasts">
      {/* docs/36 §4.3：错误级 assertive 打断读屏，其余 polite 排队——此前 toasts 无任何
          aria 语义，「保存成功/更新失败」对读屏用户完全不存在。 */}
      <span className="sr-only" role="status" aria-live="polite" data-testid="toast-live-polite">{polite}</span>
      <span className="sr-only" role="alert" aria-live="assertive" data-testid="toast-live-assertive">{assertive}</span>
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          <span className="t-icon">{t.kind === 'success' ? <Check size={15} /> : t.kind === 'error' ? <X size={15} /> : <Info size={15} />}</span>
          <div className="t-body">
            <div className="t-title">
              {t.message}
              {t.count && t.count > 1 ? <span className="t-count" style={{ marginLeft: 6, fontSize: 10, opacity: 0.75, fontWeight: 600 }}>×{t.count}</span> : null}
            </div>
            {t.detail ? <div className="t-detail">{t.detail}</div> : null}
          </div>
          {t.action ? <button className="t-action" data-testid={t.action.testId ?? 'toast-action'} onClick={() => { t.action!.onClick(); dismiss(t.id); }}>{t.action.label}</button> : null}
          <button className="icon-btn" onClick={() => dismiss(t.id)}>
            <X size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}
