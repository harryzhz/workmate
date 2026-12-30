import { describe, expect, it } from 'vitest'
import { checkApps } from '../src/sandbox.js'

const output = '<output class="result">明细</output>'
const toggle = '<input id="flag" type="checkbox">'
const label = '<label for="flag">展开</label>'
const choices = '<option value="summary">概要</option><option value="more">展开</option>'
const select = '<select id="kind">' + choices + '</select>'
const page = (selector: string, body: string) => '<style>output{display:none}' + selector + '{display:block}</style>' + body

describe('CSS interaction preflight', () => {
  it.each([
    ['select:has(option[value="more"]:checked) ~ output', '<label for="kind">分类</label>' + select + output],
    ['select:has(option:checked[value="more"])+output', select + output],
    ['input:checked ~ output', label + '<input id="flag" type="checkbox" hidden>' + output],
    ['input:checked ~ output', label + toggle + output],
    ['#flag:checked+output', label + toggle + output],
    ['#flag:checked+output', label + '<input id="flag" type="checkbox" hidden>' + output],
    ['input:checked + .result', '<label>展开<input type="checkbox" hidden>' + output + '</label>'],
    ['.panel > input[type=radio]:checked ~ .result', '<div class="panel"><input type="radio"><span></span>' + output + '</div>'],
    ['button:focus ~ .result', '<button>查看</button>' + output],
    ['.panel:has(input:checked) .result', '<div class="panel"><label>展开' + toggle + '</label>' + output + '</div>'],
    ['input:checked ~ .details output', toggle + '<div class="details">' + output + '</div>'],
  ])('accepts a matching control and feedback target [%#]', (selector, body) => {
    const source = page(selector, body)
    expect(checkApps(source)).toMatchObject({ ok: true, repairs: [], source })
  })

  it.each([
    ['#other:checked+output', label + toggle + output],
    ['.panel:has(#other:checked) .result', '<div class="panel">' + toggle + output + '</div>'],
    ['.panel:has(#flag:checked) .result', toggle + '<div class="panel">' + output + '</div>'],
    ['.panel:has(input:checked) .absent', '<div class="panel">' + toggle + output + '</div>'],
    ['#flag:checked+output', '<label for="other">展开</label><input hidden type="checkbox" id="flag">' + output],
    ['#flag:checked+output', label + '<input disabled id="flag" type="checkbox">' + output],
    ['#flag:checked+output', '<label hidden for="flag">展开</label><input hidden id="flag" type="checkbox">' + output],
    ['input:checked ~ .absent', toggle + output],
    ['input:checked + output', toggle + '<p>其他</p>' + output],
    ['input:checked ~ output', output + toggle],
    ['input:checked ~ output', '<section>' + toggle + '</section>' + output],
    ['input:checked ~ output', '<fieldset disabled>' + toggle + output + '</fieldset>'],
    ['input:checked ~ output', '<input type="text">' + output],
    ['select:has(option[value="none"]:checked) ~ output', select + output],
    ['select:has(option[value="more"]:checked) ~ output', select.replace('<select', '<select disabled') + output],
    ['select:has(option[value="more"]:checked) ~ output', select.replace('value="more"', 'disabled value="more"') + output],
    ['select:has(option[value="more"]:checked) ~ output', select.replace('value="summary"', 'disabled value="summary"') + output],
    ['#other:has(option[value="more"]:checked) ~ output', select + output],
    ['button:hover', '<button>查看</button>' + output],
    ['button:focus + output', '<button disabled>查看</button>' + output],
  ])('rejects unavailable controls, unmatched selectors and cosmetic changes [%#]', (selector, body) => {
    expect(checkApps(page(selector, body))).toEqual({ ok: false, reason: 'inactive' })
  })
})
