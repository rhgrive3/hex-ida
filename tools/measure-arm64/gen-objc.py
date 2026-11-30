#!/usr/bin/env python3
"""Generate an ObjC source with many classes/methods and message sends. Usage: gen-objc.py <out.m>"""
import sys, random
random.seed(7)
C, M = 30, 8
out = ['#import <Foundation/Foundation.h>']
for c in range(C):
    out.append(f'@interface Cls{c} : NSObject\n@property (nonatomic) NSInteger count{c};\n@property (nonatomic, copy) NSString *label{c};')
    for m in range(M): out.append(f'- (NSInteger)work{c}_{m}:(NSInteger)x with:(NSString *)s;')
    out.append(f'+ (instancetype)make{c};\n@end')
for c in range(C):
    out.append(f'@implementation Cls{c}\n+ (instancetype)make{c} {{ Cls{c} *o = [[Cls{c} alloc] init]; o.label{c} = @"cls{c}"; return o; }}')
    for m in range(M):
        body = [f'  NSInteger r = x * {m + 3} + (NSInteger)[s length];']
        if m % 3 == 0: body.append(f'  if ([s hasPrefix:@"p{m}"]) r += self.count{c};')
        if m % 3 == 1: body.append(f'  for (NSInteger i = 0; i < x; i++) {{ r ^= [[NSString stringWithFormat:@"%ld", (long)i] hash]; }}')
        if m % 3 == 2 and c + 1 < C: body.append(f'  r += [[Cls{c+1} make{c+1}] work{c+1}_{(m+1)%M}:x - 1 with:s];')
        body.append(f'  self.count{c} = r; return r;')
        out.append(f'- (NSInteger)work{c}_{m}:(NSInteger)x with:(NSString *)s {{\n' + '\n'.join(body) + '\n}')
    out.append('@end')
out.append('int main(int argc, char **argv) { @autoreleasepool { NSInteger t = 0;')
for c in range(C): out.append(f'  t += [[Cls{c} make{c}] work{c}_0:argc with:@"p0x"];')
out.append('  NSLog(@"%ld", (long)t); } return 0; }')
open(sys.argv[1], 'w').write('\n'.join(out) + '\n')
