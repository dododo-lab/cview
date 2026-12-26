// 큰 클래스를 영역별 파일로 나눌 때 쓰는 메서드 묶음 붙이기.
//   `export const xxxMethods = { a() {…}, async b() {…} }` 묶음을 클래스 프로토타입에 붙인다 — 클래스 문법으로 쓴 메서드처럼
//   열거되지 않게(enumerable: false) 붙여 for…in·Object.keys 결과가 예전과 같다. 이미 있는 이름이면 실수이므로 멈춘다.
export function mixMethods(cls, methods) {
  for (const [name, desc] of Object.entries(Object.getOwnPropertyDescriptors(methods))) {
    if (Object.prototype.hasOwnProperty.call(cls.prototype, name)) throw new Error(`${cls.name}.${name} 이(가) 이미 있습니다`);
    Object.defineProperty(cls.prototype, name, { ...desc, enumerable: false });
  }
}
