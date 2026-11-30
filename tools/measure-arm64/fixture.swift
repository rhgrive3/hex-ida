protocol Shape { func area() -> Double; var name: String { get } }
struct Rect: Shape { var w: Double; var h: Double; func area() -> Double { w * h }; var name: String { "rect" } }
struct Circle: Shape { var r: Double; func area() -> Double { 3.14159 * r * r }; var name: String { "circle" } }
enum Op { case add(Int), mul(Int), neg }
final class Accumulator { var total = 0; var log: [String] = []
  func apply(_ op: Op) { switch op { case .add(let x): total += x; log.append("add \(x)"); case .mul(let x): total *= x; log.append("mul"); case .neg: total = -total } }
  func summary() -> String { "\(total) after \(log.count)" } }
class Animal { let name: String; init(name: String) { self.name = name }; func speak() -> String { "..." } }
class Dog: Animal { override func speak() -> String { "woof \(name)" } }
class Cat: Animal { override func speak() -> String { "meow \(name)" } }
struct Stack<T> { var items: [T] = []; mutating func push(_ x: T) { items.append(x) }; mutating func pop() -> T? { items.popLast() } }
func totalArea(_ shapes: [Shape]) -> Double { shapes.reduce(0) { $0 + $1.area() } }
func parse(_ s: String) -> [Int] { s.split(separator: ",").compactMap { Int($0.trimmingCharacters(in: .whitespaces)) } }
@inline(never) func fib(_ n: Int) -> Int { n < 2 ? n : fib(n - 1) + fib(n - 2) }
let acc = Accumulator()
for v in parse(CommandLine.arguments.dropFirst().joined(separator: ",")) { acc.apply(.add(v)) }
acc.apply(.mul(3)); acc.apply(.neg)
var st = Stack<Int>(); st.push(fib(10)); _ = st.pop()
let animals: [Animal] = [Dog(name: "a"), Cat(name: "b")]
print(acc.summary(), totalArea([Rect(w: 2, h: 3), Circle(r: 1)]), animals.map { $0.speak() })
